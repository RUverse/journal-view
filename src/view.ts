import { ItemView, Menu, Notice, Scope, TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import type { HoverPopover } from "obsidian";
import type JournalViewPlugin from "./main";
import { AnchorHost, START_GUTTER, ScrollAnchor } from "./anchor";
import { AppearanceModal } from "./appearance";
import { DatePickerModal } from "./datePicker";
import { FilterModal } from "./filterModal";
import { isFilterActive } from "./filter";
import { DayHost, DaySection } from "./day";
import type { NoteEntry } from "./entry";
import { DayWalker, isOffsetReachable, monthTarget } from "./dayWalk";
import { EditorWindow, EditorWindowHost } from "./editorWindow";
import { distanceFromViewport, findAnchorIndex } from "./scroll";
import { JournalToolbar } from "./toolbar";
import { YearProgress } from "./yearProgress";
import { DAY_KEY_FORMAT } from "./noteIndex";
import { JournalFind, JournalFindHost } from "./find";
import type { FindRange } from "./findText";
import { createMoment } from "./moment";
import type { Moment } from "./moment";
import { listenForReaderScrollIntent } from "./readerInput";

export const VIEW_TYPE_JOURNAL = "journal-view";

/** Days built on either side of today when the view first opens. */
const INITIAL_RADIUS = 7;
/** How close to an end (px) the reader must get before more days are loaded. */
const LOAD_THRESHOLD = 1500;
/** Fraction of the loaded-day target that survives a trim (60 -> 48 by default). */
const TRIM_KEEP_RATIO = 0.8;
/** Days closer than this (px) to the viewport are never trimmed. */
const TRIM_DISTANCE = LOAD_THRESHOLD * 2;
/** Long jumps skip animation once the destination is further away than this many viewports. */
const SMOOTH_CENTER_VIEWPORTS = 2;
/** Per-frame scroll step (px) above which the reader is still travelling. */
const FLICK_STEP = 24;
/** How long after the last scroll step the view still counts as moving (ms). */
const FLICK_IDLE = 120;
/** Quiet time (ms) after which a scroll counts as finished. */
const SETTLE_DELAY = 180;
/** Defensive end to a centring hold when editor focus never settles. */
const FOCUS_CENTER_TIMEOUT = 3000;

type TimelineEnd = "start" | "end";

/**
 * The journal is a window of consecutive days. Every day at or near the
 * viewport is a live editor: the reader can click straight into any text they
 * can see and the day does not change shape under the cursor. Days further out
 * are static markdown previews - fully laid out, at their true heights, with
 * nothing that re-measures itself while the reader scrolls, and far cheaper to
 * keep alive. Days cross between the two only while off screen (see
 * `EditorWindow`).
 *
 * The window grows before the reader reaches its edge. A day is prepared
 * asynchronously (file read + preview render, off-DOM), then committed
 * synchronously: insert, measure, and - when it landed above the reader -
 * move the scroll position down by exactly the height that appeared, all
 * inside one task. The browser never paints a frame where the content sits
 * in the wrong place. Whatever height still drifts in afterwards is cancelled
 * out by `ScrollAnchor`.
 */
export class JournalView extends ItemView implements DayHost, AnchorHost, EditorWindowHost, JournalFindHost {
	scrollEl!: HTMLElement;
	daysEl!: HTMLElement;
	sections: DaySection[] = [];
	/** The page preview of a hovered file from a day's list. */
	hoverPopover: HoverPopover | null = null;

	private toolbar?: JournalToolbar;
	private find?: JournalFind;
	private yearProgress?: YearProgress;
	/** The open date picker, which has to go when the view does. */
	private picker: DatePickerModal | null = null;
	/** Appearance settings owned by this view while its modal is open. */
	private appearance: AppearanceModal | null = null;
	/** Filter settings owned by this view while its modal is open. */
	private filterModal: FilterModal | null = null;
	private readonly anchoring = new ScrollAnchor(this);
	private readonly editors = new EditorWindow(this);
	private walker!: DayWalker;

	/** Every path a loaded day shows or will create, to the day it belongs to. */
	private byPath = new Map<string, DaySection>();
	/** Days whose list of files the reader opened, kept while days are trimmed and rebuilt. */
	private openFileLists = new Set<string>();
	/** Days whose files changed since the last frame; null when every day's may have. */
	private changedFileDays: Set<string> | null = new Set();
	private fileDaysFrame = 0;
	private today: Moment = createMoment().startOf("day");
	private resizeObserver: ResizeObserver | null = null;
	private scrollFrame = 0;
	private animFrame = 0;
	/** Focused navigation whose editor/template layout has not settled yet. */
	private pendingFocusCenter: DaySection | null = null;
	/** The note inside that day the navigation aims at, rather than the day as a whole. */
	private pendingFocusEntry: NoteEntry | undefined;
	/** Time the focused editor/template/cursor layout became final. */
	private pendingFocusCenterReadyAt = 0;
	/** Time the current pre-paint hold began. */
	private pendingFocusCenterStartedAt = 0;
	/** Pre-paint correction that keeps navigation still while layout settles. */
	private pendingFocusCenterFrame = 0;
	/** Removes the reader-input listeners guarding `pendingFocusCenter`. */
	private endPendingFocusCenter: (() => void) | null = null;
	/** Delayed editor focus used only by the initial open on today. */
	private initialFocusTimer = 0;
	/** Cursor placement requested while the pane still had no measurable height. */
	private focusOnFirstResizeAtEnd: boolean | null = null;
	/** The note that placement is for, when navigation named one. */
	private focusOnFirstResizePath: string | undefined;
	/** Command target kept visible only until its editor receives focus. */
	private commandTargetOffset: number | null = null;
	/** Invalidates delayed command navigation when a newer destination takes over. */
	private commandNavigationToken = 0;
	/** True while a pointer is held down in the scroller (scrollbar, selection). */
	private pointerHeld = false;
	/** Scroll position and pace, used to keep editor work out of a gesture. */
	private lastScrollTop = 0;
	private lastScrollAt = 0;
	private scrollStep = 0;
	private settleTimer = 0;
	private loading: Record<TimelineEnd, boolean> = { start: false, end: false };
	private exhausted: Record<TimelineEnd, boolean> = { start: false, end: false };
	/** Bumped on teardown so in-flight loads know to abandon their work. */
	private epoch = 0;
	/** False until the view has centred on today in a laid-out pane. */
	private centered = false;
	private ready = false;
	/** Offset of the day the current window was built around. */
	private origin = 0;
	/** A settings change that arrived while a build was in flight. */
	private settingsPending = false;
	/** Rebuild-affecting settings used by the current window. */
	private appliedSettingsSignature = "";
	/** Loaded-day target already applied without necessarily rebuilding. */
	private appliedMaxLoadedDays = 0;
	private configSignature = "";
	private indexVersion = -1;
	private filteredIndexVersion = -1;
	private dayFilesVersion = -1;
	private reflectionsVersion = -1;
	private initialTarget?: { date: Moment; focusAtEnd: boolean; revealThroughFilters: boolean; path?: string };

	constructor(
		leaf: WorkspaceLeaf,
		readonly plugin: JournalViewPlugin,
	) {
		super(leaf);
		this.register(plugin.workspaceEditors.registerJournalLeaf(leaf));
		// Obsidian's workspace scope handles Escape before the find bar's DOM
		// listener can. Claim it only while focus is in journal-wide find, leaving
		// embedded-editor Escape handling (including Vim mode) untouched.
		this.scope = new Scope(this.app.scope);
		this.scope.register([], "Escape", (event) => {
			if (!this.find?.handleEscape(event)) return;
			return false;
		});
		// The active leaf keeps this scope even when focus is not inside a day.
		// A DOM listener alone misses Mod+F when the journal pane itself is
		// selected but no embedded editor owns the active element.
		this.scope.register(["Mod"], "f", () => {
			this.showFind();
			return false;
		});
		this.initialTarget = plugin.consumeInitialTarget(leaf);
		// Opening a note (from a day header, or a link inside a day) must not
		// replace the journal itself.
		this.navigation = false;
	}

	getViewType(): string {
		return VIEW_TYPE_JOURNAL;
	}

	getDisplayText(): string {
		return "Journal";
	}

	getIcon(): string {
		return "notebook";
	}

	onPaneMenu(menu: Menu, source: string): void {
		super.onPaneMenu(menu, source);
		menu.addItem((item) => item.setTitle("Random entry").setIcon("dice")
			.onClick(() => this.goToRandomDate()));
		menu.addItem((item) => item.setTitle("Statistics").setIcon("chart-no-axes-column-increasing")
			.onClick(() => void this.plugin.openStatistics().catch((error: unknown) => {
				console.error("Journal View: could not open statistics", error);
				new Notice("Could not open statistics.");
			})));
	}

	/* ----------------------------------------------------------- lifecycle */

	async onOpen(): Promise<void> {
		this.containerEl.addClass("journal-view");
		this.contentEl.empty();
		this.contentEl.addClass("journal-content");

		this.toolbar = new JournalToolbar(this, {
			onShowFilter: () => this.openFilter(),
			onShowAppearance: () => this.openAppearance(),
			onShowFind: () => this.showFind(),
			onGoToDate: () => this.openDatePicker(),
			onGoToToday: () => this.goToToday(true),
		});
		this.syncFilterButton();
		this.find = new JournalFind(this.contentEl, this);

		this.scrollEl = this.contentEl.createDiv({ cls: "journal-scroll" });
		this.yearProgress = new YearProgress(
			this.contentEl,
			this.scrollEl,
			this.plugin.settings.yearProgress,
			this.sortStep() === -1,
			(year, month) => this.goToMonth(year, month),
		);

		this.registerDomEvent(this.scrollEl, "scroll", () => this.onScroll(), { passive: true });
		this.registerDomEvent(this.scrollEl, "pointerdown", () => (this.pointerHeld = true), { passive: true });
		this.registerDomEvent(this.scrollEl, "pointerup", () => (this.pointerHeld = false), { passive: true });
		this.registerDomEvent(this.scrollEl, "pointercancel", () => (this.pointerHeld = false), { passive: true });
		// A drag that ends outside the pane never delivers its pointerup here.
		this.registerDomEvent(window, "pointerup", () => (this.pointerHeld = false), { passive: true });
		this.registerDomEvent(this.containerEl, "keydown", (event) => this.onKeydown(event), { capture: true });
		this.registerVaultEvents();
		this.register(this.plugin.dayFiles.onChanged((keys) => this.onDayFilesChanged(keys)));
		this.register(this.plugin.reflections.onChanged((keys) => this.onReflectionsChanged(keys)));
		this.register(this.plugin.reflectionRuns.onChanged((key) => this.onReflectionsChanged([key])));

		const initialTarget = this.initialTarget;
		this.initialTarget = undefined;
		let initialDate = initialTarget?.date;
		if (initialDate && !initialTarget?.revealThroughFilters && !this.isDateVisible(initialDate)) {
			initialDate = undefined;
			new Notice("That day is hidden by the current journal filters. Showing today instead.");
		}
		await this.build(initialDate, !initialDate, initialTarget?.revealThroughFilters);
		if (initialDate) this.focusOriginWhenReady(initialTarget?.focusAtEnd, initialTarget?.path);
	}

	async onClose(): Promise<void> {
		this.commandNavigationToken++;
		// Modals hold this view in their callbacks, so they have to go with it.
		this.picker?.close();
		this.appearance?.close();
		this.filterModal?.close();
		this.find?.destroy();
		this.find = undefined;
		this.toolbar?.destroy();
		this.toolbar = undefined;
		this.yearProgress?.destroy();
		this.yearProgress = undefined;
		await this.flushAll();
		this.teardown();
	}

	private teardown(): void {
		this.epoch++;
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		this.anchoring.clear();
		this.editors.destroy();
		if (this.scrollFrame) window.cancelAnimationFrame(this.scrollFrame);
		this.scrollFrame = 0;
		if (this.animFrame) window.cancelAnimationFrame(this.animFrame);
		this.animFrame = 0;
		if (this.fileDaysFrame) window.cancelAnimationFrame(this.fileDaysFrame);
		this.fileDaysFrame = 0;
		this.changedFileDays = new Set();
		this.clearPendingFocusCenter();
		window.clearTimeout(this.initialFocusTimer);
		this.initialFocusTimer = 0;
		this.focusOnFirstResizeAtEnd = null;
		this.focusOnFirstResizePath = undefined;
		this.commandTargetOffset = null;
		window.clearTimeout(this.settleTimer);
		this.settleTimer = 0;
		for (const section of this.sections) section.destroy();
		this.sections = [];
		this.byPath.clear();
		this.daysEl?.remove();
	}

	async flushAll(): Promise<void> {
		await Promise.all(this.sections.map((section) => section.flush(true)));
	}

	/* --------------------------------------------------------------- build */

	/**
	 * Builds a window of days centred on `around`, or on today when the caller
	 * has no day in mind. `focusToday` belongs to the initial open: any later
	 * rebuild happens under the reader, and taking their cursor would be theft.
	 */
	private async build(around?: Moment, focusToday = false, revealAround = false): Promise<void> {
		this.ready = false;
		this.centered = false;
		const settingsSignature = this.rebuildSettingsSignature();
		const maxLoadedDays = this.plugin.settings.maxLoadedDays;
		this.today = createMoment().startOf("day");
		this.configSignature = JSON.stringify(this.plugin.daily.config());
		this.plugin.index.ensureCurrent();
		this.plugin.filteredIndex.ensureCurrent();
		this.plugin.dayFiles.ensureCurrent();
		this.indexVersion = this.plugin.index.version;
		this.filteredIndexVersion = this.plugin.filteredIndex.version;
		this.dayFilesVersion = this.plugin.dayFiles.version;
		this.reflectionsVersion = this.plugin.reflections.version;
		this.walker = new DayWalker(
			this.today,
			this.plugin.index,
			this.plugin.shownDays,
			() => this.plugin.settings.hideEmptyDays,
		);
		this.exhausted = { start: false, end: false };
		this.loading = { start: false, end: false };
		const epoch = ++this.epoch;

		this.daysEl = this.scrollEl.createDiv({ cls: "journal-days" });
		this.yearProgress?.track(this.daysEl);
		this.lastScrollTop = 0;
		this.lastScrollAt = 0;
		this.scrollStep = 0;
		this.anchoring.resetSpacer();
		this.attachResizeObserver();

		// Command navigation may temporarily reveal an otherwise filtered day.
		const requestedOffset = around?.clone().startOf("day").diff(this.today, "days");
		const requestedIndexed =
			requestedOffset !== undefined && this.plugin.shownDays.has(this.walker.keyFor(requestedOffset));
		this.commandTargetOffset =
			revealAround &&
			requestedOffset !== undefined &&
			isOffsetReachable(requestedOffset, this.plugin.settings.hideEmptyDays, requestedIndexed)
				? requestedOffset
				: null;

		// The chosen day, plus a few days either side.
		const origin = (this.origin = this.commandTargetOffset ?? this.walker.origin(around));
		const step = this.sortStep();
		const before: number[] = [];
		let edge = origin;
		for (let i = 0; i < INITIAL_RADIUS; i++) {
			const next = this.walker.next(edge, (-step) as -1 | 1);
			if (next === null) {
				this.exhausted.start = true;
				break;
			}
			before.push(next);
			edge = next;
		}
		const after: number[] = [];
		edge = origin;
		for (let i = 0; i < INITIAL_RADIUS; i++) {
			const next = this.walker.next(edge, step);
			if (next === null) {
				this.exhausted.end = true;
				break;
			}
			after.push(next);
			edge = next;
		}
		const offsets = [...before.reverse(), origin, ...after];

		const sections = offsets.map((offset) => this.createSection(offset));
		await Promise.all(sections.map((section) => section.prepare()));
		if (epoch !== this.epoch) {
			for (const section of sections) section.destroy();
			return;
		}
		this.commit(sections, "end");
		this.appliedSettingsSignature = settingsSignature;
		this.appliedMaxLoadedDays = maxLoadedDays;

		this.ready = true;
		// Files that changed while the days were being read.
		this.scheduleRelist();
		if (this.scrollEl.clientHeight > 0) {
			// Only now is it known whether days can still arrive above the first
			// one, which is what decides the spacer's resting height.
			this.anchoring.setSpacer(this.anchoring.spacerBase());
			this.centerOn(this.sectionAt(origin), "instant");
			this.centered = true;
			// The days on screen become editors before the reader has looked at
			// them; that changes their heights, so aim at the origin again.
			this.editors.update({ includeVisible: true });
			this.centerOn(this.sectionAt(origin), "instant");
		} // else: the pane is hidden; the first real resize centres it.
		this.updateHeaderLabel();
		this.find?.sectionsChanged();

		if (
			focusToday &&
			this.plugin.settings.focusTodayOnOpen &&
			this.app.workspace.getActiveViewOfType(JournalView) === this
		) {
			this.initialFocusTimer = window.setTimeout(() => {
				this.initialFocusTimer = 0;
				const section = this.sectionAt(0);
				if (section) this.focusAfterCenter(section, true);
			}, 50);
		}
		// A short viewport may already sit near an end.
		this.onScroll();

		// A settings change that landed mid-build was read against the values
		// this window was built from; redo it now the view is whole again.
		if (this.settingsPending) {
			this.settingsPending = false;
			await this.rebuild(this.visibleDate(), focusToday, revealAround);
		}
	}

	/** Rebuilds everything, e.g. after the daily-note format changed. */
	async rebuild(around?: Moment, focusToday = false, revealAround = false): Promise<void> {
		// Closed for business from here on: flushing is asynchronous, and a
		// change arriving during it must queue rather than start a second
		// rebuild alongside this one.
		this.ready = false;
		await this.flushAll();
		this.teardown();
		await this.build(around, focusToday, revealAround);
	}

	/** The day the reader is currently looking at, if the view has one. */
	private visibleDate(): Moment | undefined {
		if (!this.ready) return undefined;
		// A hidden pane measures as zero-height, so nothing can be located in
		// it; the anchor still names the day it was left on.
		const measurable = this.scrollEl && this.scrollEl.clientHeight > 0;
		const near = measurable ? this.anchoring.sectionNear(this.scrollEl.scrollTop) : null;
		return (near ?? this.anchoring.section)?.date;
	}

	private createSection(offset: number): DaySection {
		return new DaySection(this, this.walker.dateFor(offset), offset);
	}

	/** Shared visibility predicate for the timeline, calendar and direct navigation. */
	private isDateVisible(date: Moment): boolean {
		const day = date.clone().startOf("day");
		if (day.isSame(createMoment().startOf("day"), "day")) return true;
		this.plugin.index.ensureCurrent();
		this.plugin.filteredIndex.ensureCurrent();
		this.plugin.dayFiles.ensureCurrent();
		const key = day.format("YYYY-MM-DD");
		return (
			this.plugin.shownDays.has(key) ||
			(!this.plugin.index.has(key) && !this.plugin.settings.hideEmptyDays)
		);
	}

	/** Date offset step made by moving down through the rendered timeline. */
	sortStep(): -1 | 1 {
		return this.plugin.settings.daySortDirection === "descending" ? -1 : 1;
	}

	/** DOM-order comparison for two date offsets. */
	private compareOffsets(left: number, right: number): number {
		return (left - right) * this.sortStep();
	}

	/**
	 * Carries date headings on the first rendered day in each group. Keeping the
	 * headings inside a day means loading, trimming and scroll anchoring still
	 * have one layout unit per date. Hidden empty days do not count as starts.
	 */
	private syncDateSeparators(): void {
		const showMonths = this.plugin.settings.showMonthSeparators;
		const showYears = this.plugin.settings.groupDaysByYear;
		let previousYear: string | null = null;
		let previousMonth: string | null = null;
		for (const section of this.sections) {
			if (section.isHidden) {
				section.setYearSeparator(false);
				section.setMonthSeparator(false);
				continue;
			}
			const year = section.date.format("YYYY");
			const month = section.date.format("YYYY-MM");
			// A year heading marks a boundary between rendered days; the sticky
			// toolbar supplies context for the first day in the current window.
			section.setYearSeparator(showYears && previousYear !== null && year !== previousYear);
			section.setMonthSeparator(showMonths && month !== previousMonth);
			previousYear = year;
			previousMonth = month;
		}
	}

	private sectionAt(offset: number): DaySection | undefined {
		return this.sections.find((section) => section.offset === offset);
	}

	private indexPaths(): void {
		this.byPath.clear();
		for (const section of this.sections) this.indexDay(section);
	}

	/** Maps every note path of `day` - existing or still to be created - to it. */
	private indexDay(day: DaySection): void {
		for (const entry of day.entries) {
			this.byPath.set(entry.path, day);
			if (entry.file) this.byPath.set(entry.file.path, day);
		}
	}

	private unindexDay(day: DaySection): void {
		for (const [path, section] of this.byPath) {
			if (section === day) this.byPath.delete(path);
		}
	}

	/* ------------------------------------------------------------- loading */

	/**
	 * Inserts fully-prepared days into the DOM. Each day's preview was
	 * rendered before this is called, so insertion and layout happen within a
	 * single task at the days' true heights - the browser cannot paint a
	 * half-committed batch.
	 */
	private commit(sections: DaySection[], where: TimelineEnd): void {
		const fragment = createFragment();
		for (const section of sections) fragment.appendChild(section.el);
		if (where === "start") this.daysEl.insertBefore(fragment, this.daysEl.firstChild);
		else this.daysEl.appendChild(fragment);
		for (const section of sections) {
			this.indexDay(section);
			this.resizeObserver?.observe(section.el);
		}
		if (where === "start") this.sections.unshift(...sections);
		else this.sections.push(...sections);
		this.syncDateSeparators();
		// A day can land inside the editor window on a tall pane.
		this.editors.schedule();
		if (this.ready) this.find?.sectionsChanged();
	}

	/** True while the viewport is within loading distance of a physical end. */
	private needsMore(end: TimelineEnd): boolean {
		const { scrollTop, scrollHeight, clientHeight } = this.scrollEl;
		if (end === "start") return scrollTop < LOAD_THRESHOLD;
		return scrollHeight - scrollTop - clientHeight < LOAD_THRESHOLD;
	}

	/**
	 * Extends the window one day at a time until the reader has LOAD_THRESHOLD
	 * of content between them and the end again. One day per frame keeps the
	 * cost of building an editor from ever stalling a scroll gesture, and
	 * inserting above the reader is offset by scrolling down the exact height
	 * that appeared - in the same task, so nothing on screen moves.
	 */
	private async extend(end: TimelineEnd): Promise<void> {
		if (!this.ready || this.loading[end] || this.exhausted[end]) return;
		if (!this.sections.length || this.scrollEl.clientHeight === 0) return;
		this.loading[end] = true;
		try {
			const sortStep = this.sortStep();
			const step = (end === "start" ? -sortStep : sortStep) as -1 | 1;
			// A generous cap in case something keeps the loop from converging.
			for (let i = 0; i < 50 && this.needsMore(end); i++) {
				const edge =
					end === "start" ? this.sections[0].offset : this.sections[this.sections.length - 1].offset;
				const next = this.walker.next(edge, step);
				if (next === null) {
					this.exhausted[end] = true;
					return;
				}

				const epoch = this.epoch;
				const section = this.createSection(next);
				await section.prepare();
				if (epoch !== this.epoch) {
					section.destroy();
					return;
				}

				if (end === "start") {
					const referenceDay = this.sections[0];
					const before = referenceDay.contentTop;
					// The compensating write below happens anyway, so the
					// spacer is topped back up in the same breath - it is what
					// absorbs late height changes (images loading, the day
					// being edited growing) without touching the scroll
					// position.
					const base = this.anchoring.spacerBase();
					if (this.anchoring.spacerHeight() < base) this.anchoring.setSpacer(base);
					this.commit([section], "start");
					const delta = referenceDay.contentTop - before;
					if (delta !== 0) this.scrollEl.scrollTop += delta;
					this.editors.declareScroll();
					this.anchoring.pin();
				} else {
					this.commit([section], "end");
				}
				this.trim(end === "start" ? "end" : "start");

				await this.nextFrame();
				if (epoch !== this.epoch) return;
			}
		} finally {
			this.loading[end] = false;
		}
	}

	private nextFrame(): Promise<void> {
		return new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
	}

	/**
	 * Caps how many days are alive at once by dropping them from the end the
	 * reader is moving away from. Removing below the viewport is free;
	 * removing above it pulls the scroll position up by the removed height in
	 * the same task, so nothing on screen moves. Unsaved edits are handed to
	 * the save queue by `destroy`, and a trimmed end is no longer exhausted -
	 * scrolling back simply reloads it.
	 */
	private trim(end: TimelineEnd): void {
		const maxSections = this.plugin.settings.maxLoadedDays;
		if (this.sections.length <= maxSections) return;
		const trimKeep = Math.floor(maxSections * TRIM_KEEP_RATIO);
		let budget = this.sections.length - trimKeep;
		const victims: DaySection[] = [];

		if (end === "end") {
			for (let i = this.sections.length - 1; i >= 0 && budget > 0; i--, budget--) {
				const section = this.sections[i];
				if (section.hasFocus || this.distanceFrom(section) < TRIM_DISTANCE) break;
				victims.push(section);
			}
			if (!victims.length) return;
			this.sections.length -= victims.length;
			for (const section of victims) this.forget(section);
			this.syncDateSeparators();
		} else {
			for (let i = 0; i < this.sections.length && budget > 0; i++, budget--) {
				const section = this.sections[i];
				if (section.hasFocus || this.distanceFrom(section) < TRIM_DISTANCE) break;
				victims.push(section);
			}
			const referenceDay = this.sections[victims.length];
			if (!victims.length || !referenceDay) return;
			const before = referenceDay.contentTop;
			this.sections.splice(0, victims.length);
			for (const section of victims) this.forget(section);
			this.syncDateSeparators();
			const delta = referenceDay.contentTop - before;
			if (delta !== 0) this.scrollEl.scrollTop += delta;
			this.editors.declareScroll();
			this.anchoring.pin();
		}
		this.exhausted[end] = false;
		this.find?.sectionsChanged();
	}

	private forget(section: DaySection): void {
		this.resizeObserver?.unobserve(section.el);
		this.unindexDay(section);
		this.anchoring.forget(section);
		section.destroy();
	}

	/**
	 * True while `el` is out of sight. Swapping a note's body is only ever
	 * allowed here, and the answer has to be asked for again after any await -
	 * rendering a preview takes long enough for a scroll to bring the note back.
	 */
	isOffScreen(el: HTMLElement): boolean {
		if (!this.scrollEl || this.scrollEl.clientHeight === 0) return true;
		return distanceFromViewport(this.scrollEl, el) > 0;
	}

	private distanceFrom(section: DaySection): number {
		return distanceFromViewport(this.scrollEl, section.el);
	}

	/* --------------------------------------------------- collaborator hooks */

	isReady(): boolean {
		return this.ready;
	}

	/** True while the view is moving fast enough that the reader is still travelling. */
	isFlicking(): boolean {
		return this.scrollStep > FLICK_STEP && performance.now() - this.lastScrollAt < FLICK_IDLE;
	}

	isPointerHeld(): boolean {
		return this.pointerHeld;
	}

	settleAnchor(): void {
		this.anchoring.settle();
	}

	/** True once the walk has run out of days to put above the first one. */
	atTimelineStart(): boolean {
		return this.exhausted.start;
	}

	onAnchorScroll(): void {
		this.editors.declareScroll();
	}

	onGuardScroll(top: number): void {
		this.lastScrollTop = top;
		this.anchoring.pin();
	}

	/**
	 * Called once the scroll has been quiet for a moment. This is when work
	 * that has to write the scroll position is safe: nothing is in flight for
	 * it to cut short.
	 */
	private onSettle(): void {
		this.settleTimer = 0;
		if (!this.ready || !this.scrollEl || this.scrollEl.clientHeight === 0) return;
		// Whatever the spacer had to spend on corrections is put back here, and
		// the position that leaves is the one the reader is now at.
		if (this.anchoring.replenishSpacer()) this.lastScrollTop = this.scrollEl.scrollTop;
		this.editors.update();
	}

	/* ---------------------------------------------------------- pane layout */

	private attachResizeObserver(): void {
		this.resizeObserver?.disconnect();
		this.resizeObserver = new ResizeObserver(() => this.handleResize());
		this.resizeObserver.observe(this.scrollEl);
	}

	private handleResize(): void {
		if (!this.ready) return;
		if (!this.centered) {
			// The view was built while its pane was hidden; centre it on the
			// first frame it actually has a size.
			if (this.scrollEl.clientHeight === 0) return;
			this.anchoring.resetSpacer();
			this.anchoring.setSpacer(this.anchoring.spacerBase());
			const section = this.sectionAt(this.origin) ?? this.sections[0];
			this.centerOn(section, "instant");
			this.centered = true;
			this.editors.update({ includeVisible: true });
			this.centerOn(section, "instant");
			if (this.focusOnFirstResizeAtEnd !== null) {
				const atEnd = this.focusOnFirstResizeAtEnd;
				const path = this.focusOnFirstResizePath;
				this.focusOnFirstResizeAtEnd = null;
				this.focusOnFirstResizePath = undefined;
				this.focusAfterCenter(section, atEnd, this.aimAt(section, path));
			}
			this.onScroll();
			return;
		}
		this.anchoring.settle();
		// Section ResizeObserver callbacks run after layout but before paint. Keep
		// a focused navigation centred in that same frame, so an editor replacing
		// its shorter preview is never shown at the preview's old position.
		this.correctPendingFocusCenter();
		// A pane that changed size has a different set of days near enough to
		// the viewport to be worth an editor.
		this.editors.schedule();
	}

	/* ------------------------------------------------------------ scrolling */

	private onScroll(): void {
		// The timeline never scrolls sideways, but `overflow-x: hidden` only
		// keeps the reader from doing it: the browser still scrolls there to
		// keep a caret in view, wherever anything in a loaded day is wider
		// than the pane, and nothing would bring it back. Text typed in by an
		// Android keyboard's clipboard suggestion sits unwrapped for a moment,
		// which is enough.
		if (this.scrollEl.scrollLeft !== 0) this.scrollEl.scrollLeft = 0;

		// Taken before anything below moves the position: this is the reader's
		// own step, and it is roughly per frame - the browser fires at most one
		// scroll event per frame.
		const top = this.scrollEl.scrollTop;
		this.scrollStep = Math.abs(top - this.lastScrollTop);
		this.lastScrollTop = top;
		this.lastScrollAt = performance.now();
		window.clearTimeout(this.settleTimer);
		this.settleTimer = window.setTimeout(() => this.onSettle(), SETTLE_DELAY);

		// Two steps, in this order. Within a frame, scroll events run before
		// ResizeObserver callbacks - so when a day changed height in a
		// background task (an editor expanding as it is revealed), this scroll
		// event sees the shifted layout before the observer has re-pinned it.
		// Settling the drift against the previous anchor first keeps that
		// shift out of the reader's view; re-anchoring straight away would
		// accept the shifted layout as truth, which reads as the view jumping
		// by exactly the amount the day grew.
		this.anchoring.settle();
		this.anchoring.pin();
		// Approaching the top of the timeline: give back the spacer before the
		// reader is close enough to see it as blank.
		this.anchoring.collapseStartSpacer();

		if (this.scrollFrame) return;
		this.scrollFrame = window.requestAnimationFrame(() => {
			this.scrollFrame = 0;
			if (!this.scrollEl || !this.ready) return;
			this.updateHeaderLabel();
			this.editors.update();
			if (this.needsMore("start")) void this.extend("start");
			if (this.needsMore("end")) void this.extend("end");
		});
	}

	private onKeydown(event: KeyboardEvent): void {
		if (
			event.key.toLowerCase() !== "f" ||
			(!event.metaKey && !event.ctrlKey) ||
			event.altKey ||
			event.shiftKey
		) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		this.showFind();
	}

	showFind(): void {
		this.find?.show();
	}

	setFindMode(open: boolean): void {
		this.toolbar?.setVisible(!open);
	}

	isFindReady(): boolean {
		return this.ready;
	}

	/**
	 * The day the reader is on: the one with focus, else `previous` - the day
	 * focus left for the find bar - while it is still on screen, else the day
	 * the scroll position is pinned to.
	 */
	findAnchorSection(previous: DaySection | null = null): DaySection | null {
		const focused = this.sections.find((section) => section.hasFocus);
		if (focused) return focused;
		if (previous && this.sections.includes(previous) && !this.isOffScreen(previous.el)) return previous;
		if (!this.ready || !this.scrollEl || this.scrollEl.clientHeight === 0) return this.anchoring.section;
		return this.anchoring.sectionNear(this.scrollEl.scrollTop) ?? this.anchoring.section;
	}

	revealFindMatch(section: DaySection, entry: NoteEntry, range: FindRange): void {
		if (!entry.el.isConnected) return;
		this.centerOn(section, "instant");
		const mounted = this.editors.mountForFind(entry);
		const reveal = () => {
			if (!entry.el.isConnected) return;
			entry.revealFindRange(range);
			this.editors.declareScroll();
			this.anchoring.pin();
		};
		if (!mounted) {
			reveal();
			window.requestAnimationFrame(reveal);
			return;
		}
		// Let the editor mount guard finish before the intentional match reveal;
		// otherwise a deep result in a long preview resembles the mount jump that
		// the guard is designed to undo.
		window.requestAnimationFrame(() => window.requestAnimationFrame(reveal));
	}

	async loadFindDate(date: Moment): Promise<void> {
		await this.rebuild(date, false);
	}

	/**
	 * Today sits at the top of a newest-first timeline: everything a centred day
	 * would be pushed down by is either empty future dates or the room held for
	 * them. Resting it just below the top of the viewport instead shows as much
	 * of the day as the pane can hold, which is what the reader came back for.
	 * Older days, and today in an oldest-first timeline, still centre - they
	 * have real days on both sides.
	 */
	private restsAtTop(section: DaySection): boolean {
		return this.sortStep() === -1 && section.offset === 0;
	}

	/**
	 * Where the scroller has to sit for `section` to be in its resting place,
	 * or for `entry` in it when navigation aims at one of its further notes.
	 */
	private restTarget(section: DaySection, entry?: NoteEntry): number {
		const note = section.boxFor(entry);
		// A day resting at the top is measured whole, headings included: they
		// name the month the reader is arriving in, so they belong on screen.
		const target = note
			? note.top - Math.max(0, (this.scrollEl.clientHeight - note.height) / 2)
			: this.restsAtTop(section)
				? section.dayTop - START_GUTTER
				: section.cardTop - Math.max(0, (this.scrollEl.clientHeight - section.cardHeight) / 2);
		const limit = Math.max(0, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
		return Math.min(Math.max(0, target), limit);
	}

	/** The height navigation to `section`, or to `entry` in it, tries to fit on screen. */
	private aimedHeight(section: DaySection, entry?: NoteEntry): number {
		return section.boxFor(entry)?.height ?? section.cardHeight;
	}

	private centerBehavior(section: DaySection, entry?: NoteEntry): "instant" | "smooth" {
		const distance = Math.abs(this.restTarget(section, entry) - this.scrollEl.scrollTop);
		return distance > this.scrollEl.clientHeight * SMOOTH_CENTER_VIEWPORTS ? "instant" : "smooth";
	}

	private centerSection(section: DaySection, focus: boolean, atEnd = false, entry?: NoteEntry): void {
		this.clearPendingFocusCenter();
		this.centerOn(
			section,
			this.centerBehavior(section, entry),
			focus ? () => this.focusAfterCenter(section, atEnd, entry) : undefined,
			entry,
		);
	}

	private focusAfterCenter(section: DaySection, atEnd: boolean, entry?: NoteEntry): void {
		// Even an editor that retained focus can have stale offscreen measurements.
		this.armPendingFocusCenter(section, entry);
		if (!section.focusEditor(atEnd, entry)) {
			this.setCommandTarget(null);
			this.clearPendingFocusCenter();
			return;
		}
		this.setCommandTarget(null);
		// Cursor reveal registers its frame during focus. Registering this one
		// afterwards makes the centring correction the last write before paint.
		this.schedulePendingFocusCenter();
	}

	private armPendingFocusCenter(section: DaySection, entry?: NoteEntry): void {
		this.clearPendingFocusCenter();
		this.pendingFocusCenter = section;
		this.pendingFocusEntry = entry;
		this.pendingFocusCenterReadyAt = 0;
		this.pendingFocusCenterStartedAt = performance.now();
		this.endPendingFocusCenter = listenForReaderScrollIntent(this.scrollEl, () =>
			this.clearPendingFocusCenter(),
		);
	}

	private clearPendingFocusCenter(): void {
		this.pendingFocusCenter = null;
		this.pendingFocusEntry = undefined;
		this.pendingFocusCenterReadyAt = 0;
		this.pendingFocusCenterStartedAt = 0;
		if (this.pendingFocusCenterFrame) window.cancelAnimationFrame(this.pendingFocusCenterFrame);
		this.pendingFocusCenterFrame = 0;
		this.endPendingFocusCenter?.();
		this.endPendingFocusCenter = null;
	}

	private schedulePendingFocusCenter(): void {
		if (!this.pendingFocusCenter || this.pendingFocusCenterFrame) return;
		this.pendingFocusCenterFrame = window.requestAnimationFrame(() => this.holdPendingFocusCenter());
	}

	private holdPendingFocusCenter(): void {
		this.pendingFocusCenterFrame = 0;
		const section = this.pendingFocusCenter;
		if (!section?.el.isConnected || !this.scrollEl?.isConnected) {
			this.clearPendingFocusCenter();
			return;
		}
		if (performance.now() - this.pendingFocusCenterStartedAt >= FOCUS_CENTER_TIMEOUT) {
			this.clearPendingFocusCenter();
			return;
		}

		this.correctPendingFocusCenter();

		if (
			this.pendingFocusCenterReadyAt &&
			performance.now() - this.pendingFocusCenterReadyAt >= SETTLE_DELAY
		) {
			this.clearPendingFocusCenter();
			return;
		}
		this.schedulePendingFocusCenter();
	}

	private correctPendingFocusCenter(): void {
		const section = this.pendingFocusCenter;
		const entry = this.pendingFocusEntry;
		if (!section?.el.isConnected || this.aimedHeight(section, entry) > this.scrollEl.clientHeight) return;
		const target = this.restTarget(section, entry);
		if (Math.abs(target - this.scrollEl.scrollTop) < 0.5) return;
		const before = this.scrollEl.scrollTop;
		this.scrollEl.scrollTop = target;
		if (Math.abs(this.scrollEl.scrollTop - before) < 0.5) return;
		this.editors.declareScroll();
		this.anchoring.pin();
		// Stay through a full quiet period after the last correction.
		if (this.pendingFocusCenterReadyAt) this.pendingFocusCenterReadyAt = performance.now();
	}

	private centerOn(
		section: DaySection | undefined,
		behavior: "instant" | "smooth",
		onArrive?: () => void,
		entry?: NoteEntry,
	): void {
		if (!section) return;
		if (this.animFrame) {
			window.cancelAnimationFrame(this.animFrame);
			this.animFrame = 0;
		}
		if (behavior === "instant") {
			this.scrollEl.scrollTop = this.restTarget(section, entry);
			this.editors.declareScroll();
			this.anchoring.pin();
			onArrive?.();
			return;
		}

		// The scroll animation is driven by hand, recomputing the destination
		// every frame. The browser's own smooth scrolling aims at a fixed
		// pixel offset and abandons the animation the moment anything else
		// touches scrollTop - a batch loading mid-flight would leave it
		// stranded somewhere random.
		const started = performance.now();
		const step = () => {
			this.animFrame = 0;
			if (!this.scrollEl || !section.el.isConnected) return;
			const target = this.restTarget(section, entry);
			const remaining = target - this.scrollEl.scrollTop;
			if (Math.abs(remaining) < 4 || performance.now() - started > 1500) {
				this.scrollEl.scrollTop = target;
				this.editors.declareScroll();
				this.anchoring.pin();
				onArrive?.();
				return;
			}
			this.scrollEl.scrollTop += remaining * 0.22;
			this.editors.declareScroll();
			this.anchoring.pin();
			this.animFrame = window.requestAnimationFrame(step);
		};
		this.animFrame = window.requestAnimationFrame(step);
	}

	goToToday(focus = false): void {
		const navigationToken = ++this.commandNavigationToken;
		this.setCommandTarget(null);
		const now = createMoment().startOf("day");
		const section = this.sectionAt(0);
		if (!now.isSame(this.today, "day") || !section) {
			// Midnight has passed, or today was trimmed away after a long
			// scroll - rebuilding recentres on today directly.
			void this.rebuild().then(() => {
				if (navigationToken !== this.commandNavigationToken) return;
				const section = this.sectionAt(0);
				if (focus && section) this.focusAfterCenter(section, true);
			});
			return;
		}
		// Focus only once the animation has arrived: focusing an editor makes
		// the browser scroll it into view, which would fight the animation.
		this.centerSection(section, focus, true);
	}

	/**
	 * Command navigation that keeps the same near-scroll and far-snap behavior
	 * as Today, aimed at the note at `path` when given.
	 */
	goToCommandDate(date: Moment, focus = true, path?: string): void {
		this.navigateToDate(date, focus, true, true, path);
	}

	/** Opens the calendar, on the day the reader is currently looking at. */
	private openDatePicker(): void {
		// The dots come straight from the index, so it has to agree with the
		// vault's current daily-note configuration before any of them are drawn.
		this.plugin.index.ensureCurrent();
		this.plugin.filteredIndex.ensureCurrent();
		this.picker?.close();
		this.plugin.dayFiles.ensureCurrent();
		const picker = new DatePickerModal(this.app, {
			index: this.plugin.shownDays,
			notes: this.plugin.filteredIndex,
			today: createMoment().startOf("day"),
			current: this.visibleDate(),
			allowDistantNotes: this.plugin.settings.hideEmptyDays,
			isVisible: (date) => this.isDateVisible(date),
			onPick: (date) => this.goToDate(date),
			onDismiss: () => {
				if (this.picker === picker) this.picker = null;
			},
		});
		this.picker = picker;
		picker.open();
	}

	/** Moves the journal to a random earlier day with a note the filters include. */
	private goToRandomDate(): void {
		this.plugin.filteredIndex.ensureCurrent();
		const past = this.plugin.filteredIndex.keysBefore(createMoment().format(DAY_KEY_FORMAT));
		// Leave out the day being read, so every pick moves the journal.
		const current = this.visibleDate()?.format(DAY_KEY_FORMAT);
		const candidates = past.length > 1 ? past.filter((key) => key !== current) : past;
		if (!candidates.length) {
			new Notice("There are no earlier notes to go to.");
			return;
		}
		const key = candidates[Math.floor(Math.random() * candidates.length)];
		this.goToDate(createMoment(key, DAY_KEY_FORMAT, true), false);
	}

	/** Opens the global journal visibility controls. */
	private openFilter(): void {
		this.filterModal?.close();
		const filterModal = new FilterModal(this.app, this.plugin, {
			onDismiss: () => {
				if (this.filterModal === filterModal) this.filterModal = null;
			},
		});
		this.filterModal = filterModal;
		filterModal.open();
	}

	/** Opens the global metadata display controls. */
	private openAppearance(): void {
		this.appearance?.close();
		const appearance = new AppearanceModal(this.app, this.plugin, {
			onDismiss: () => {
				if (this.appearance === appearance) this.appearance = null;
			},
		});
		this.appearance = appearance;
		appearance.open();
	}

	/** Moves the journal to a month (0-based) selected on the year progress strip. */
	private goToMonth(year: number, month: number): void {
		this.plugin.index.ensureCurrent();
		this.plugin.filteredIndex.ensureCurrent();
		this.plugin.dayFiles.ensureCurrent();
		const target = monthTarget(
			this.plugin.shownDays,
			year,
			month,
			createMoment().format(DAY_KEY_FORMAT),
			this.plugin.settings.hideEmptyDays,
			(key) => this.isDateVisible(createMoment(key, DAY_KEY_FORMAT, true)),
		);
		if (target) this.goToDate(createMoment(target, DAY_KEY_FORMAT, true), false);
	}

	/**
	 * Moves the journal to a visible `date`, and to the note at `path` in it
	 * when there is one. The same predicate is used by every caller so direct
	 * navigation cannot temporarily reveal a filtered note.
	 */
	goToDate(date: Moment, focus = true, path?: string): void {
		this.navigateToDate(date, focus, false, false, path);
	}

	private navigateToDate(
		date: Moment,
		focus: boolean,
		atEnd: boolean,
		revealThroughFilters: boolean,
		path?: string,
	): void {
		// A date can arrive from a picker that outlived the view it was opened
		// from - the plugin reloading under it, say.
		if (!this.scrollEl?.isConnected) return;
		// A freshly created view may still be waiting to focus today. A direct
		// navigation owns focus now, so do not let that delayed callback steal it.
		window.clearTimeout(this.initialFocusTimer);
		this.initialFocusTimer = 0;
		const navigationToken = ++this.commandNavigationToken;
		const day = date.clone().startOf("day");
		this.setCommandTarget(null);
		if (!revealThroughFilters && !this.isDateVisible(day)) {
			new Notice("That day is hidden by the current journal filters. Showing today instead.");
			this.goToToday(focus);
			return;
		}
		const offset = day.diff(this.today, "days");
		const indexed = this.plugin.shownDays.has(this.walker.keyFor(offset));
		if (!isOffsetReachable(offset, this.plugin.settings.hideEmptyDays, indexed)) return;
		// A view built while hidden has not committed to a scroll position yet.
		// Rebuild around the requested day so its first measurable resize cannot
		// centre the old origin over this navigation.
		if (!this.centered) {
			this.setCommandTarget(revealThroughFilters ? offset : null);
			void this.rebuild(day, false, revealThroughFilters).then(() => {
				if (navigationToken !== this.commandNavigationToken) return;
				if (focus) this.focusOriginWhenReady(atEnd, path);
			});
			return;
		}
		const timelineCurrent = createMoment().startOf("day").isSame(this.today, "day");
		const section = timelineCurrent ? this.sectionAt(offset) : undefined;
		if (section) {
			this.setCommandTarget(revealThroughFilters ? offset : null);
			// Focusing only once the animation has arrived: focus scrolls the
			// editor into view, which would fight it. Same as `goToToday`.
			this.centerSection(section, focus, atEnd, this.aimAt(section, path));
			return;
		}
		if (timelineCurrent && revealThroughFilters) {
			// A filtered target may fall inside the loaded range without having a
			// section. Insert it while still hidden, then reveal it only after its
			// real file content is loaded so a blank editor can never replace a note.
			const fresh = this.ensureSectionFor(offset, false);
			if (fresh) {
				void fresh.reload().then(() => {
					if (
						navigationToken !== this.commandNavigationToken ||
						!fresh.el.isConnected ||
						!this.centered
					) {
						return;
					}
					this.setCommandTarget(offset);
					this.centerSection(fresh, focus, atEnd, this.aimAt(fresh, path));
				});
				return;
			}
		}
		this.setCommandTarget(revealThroughFilters ? offset : null);
		void this.rebuild(day, false, revealThroughFilters).then(() => {
			if (navigationToken !== this.commandNavigationToken) return;
			const section = this.sectionAt(this.origin);
			if (!section) return;
			const entry = this.aimAt(section, path);
			if (focus) this.focusAfterCenter(section, atEnd, entry);
			else if (entry) this.centerOn(section, "instant", undefined, entry);
		});
	}

	/**
	 * The note at `path` in `section`, which navigation aims at rather than the
	 * day. A note the filters leave out of its day cannot be shown, so the day
	 * is shown without it.
	 */
	private aimAt(section: DaySection, path?: string): NoteEntry | undefined {
		if (!path) return undefined;
		const entry = section.entries.find((candidate) => candidate.path === path);
		if (!entry?.isHidden) return entry;
		new Notice("That note is hidden by the current journal filters. Showing its day instead.");
		return undefined;
	}

	/** Re-applies normal filtering as soon as focus itself can guard the command target. */
	private setCommandTarget(offset: number | null): void {
		const previous = this.commandTargetOffset;
		if (previous === offset) return;
		this.commandTargetOffset = offset;
		let changed = false;
		for (const candidate of new Set([previous, offset])) {
			if (candidate === null) continue;
			const section = this.sectionAt(candidate);
			if (!section) continue;
			changed = section.refreshVisibility() || changed;
		}
		if (!changed) return;
		this.syncDateSeparators();
		this.find?.sectionsChanged();
	}

	private focusOriginWhenReady(atEnd = false, path?: string): void {
		const section = this.sectionAt(this.origin);
		if (this.centered && section) {
			this.focusAfterCenter(section, atEnd, this.aimAt(section, path));
			return;
		}
		this.focusOnFirstResizeAtEnd = atEnd;
		this.focusOnFirstResizePath = path;
	}

	private updateHeaderLabel(): void {
		if (!this.ready || !this.toolbar) return;
		// The first day at the viewport top determines the sticky group label, and
		// the day across its middle the month the year progress strip marks, which
		// is where navigation centres a day. The indexed lookup skips filtered
		// days, falls back to the first day in top padding, and retains the last
		// day in bottom padding.
		const dayAt = (position: number) => {
			const at = findAnchorIndex(
				this.sections.length,
				(index) => {
					const el = this.sections[index].el;
					return el.offsetParent === null ? null : el.offsetTop;
				},
				position,
			);
			return at >= 0 ? this.sections[at] : this.anchoring.section;
		};
		const section = dayAt(this.scrollEl.scrollTop);
		const middle = dayAt(this.scrollEl.scrollTop + this.scrollEl.clientHeight / 2);
		if (middle) this.yearProgress?.show(new Date(middle.date.valueOf()));
		let label = "Journal";
		if (section && this.plugin.settings.showMonthSeparators) label = section.date.format("MMMM YYYY");
		else if (section && this.plugin.settings.groupDaysByYear) label = section.date.format("YYYY");
		this.toolbar.setLabel(label);
	}

	/* -------------------------------------------------------- vault events */

	private registerVaultEvents(): void {
		this.registerEvent(
			this.app.vault.on("create", (file) => {
				if (file instanceof TFile) this.attachFile(file);
			}),
		);

		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				this.syncWithIndex();
				const section = this.byPath.get(file.path) ?? this.ensureVisiblePath(file.path);
				if (section) this.syncDay(section);
			}),
		);

		this.registerEvent(
			this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
				this.syncWithIndex();
				const previous = this.byPath.get(oldPath) ?? this.ensureVisiblePath(oldPath);
				if (previous) this.syncDay(previous);
				if (file instanceof TFile) this.attachFile(file);
			}),
		);

		this.registerEvent(
			this.app.metadataCache.on("changed", (file, data) => {
				const indexChanged = this.syncWithIndex();
				let section = this.byPath.get(file.path);
				if (!section && indexChanged) {
					const key = this.plugin.index.keyForPath(file.path);
					if (key && this.plugin.filteredIndex.has(key)) {
						section = this.ensureSectionFor(this.walker.offsetFor(key));
						// A day already loaded may not show this note yet.
						if (section) this.syncDay(section);
					}
				}
				const entry = section?.entryFor(file);
				if (section && entry) {
					section.refreshState();
					this.syncDateSeparators();
					void entry.reload(data);
				}
			}),
		);

		// The daily-note configuration can change under us (core settings,
		// Periodic Notes); re-resolve paths when it does, and roll over at
		// midnight if the view has been left open.
		this.registerInterval(
			window.setInterval(() => {
				this.revalidatePaths();
				this.checkDayRollover();
			}, 30_000),
		);
		this.registerEvent(this.app.workspace.on("layout-change", () => this.revalidatePaths()));
	}

	private checkDayRollover(): void {
		if (!this.ready) return;
		if (createMoment().startOf("day").isSame(this.today, "day")) return;
		if (this.sections.some((section) => section.hasFocus)) return;
		void this.rebuild();
	}

	private attachFile(file: TFile): void {
		this.syncWithIndex();
		let section = this.byPath.get(file.path);
		if (!section) {
			// A note can appear for a day the view skipped over (sync, another
			// window, "hide empty days" turned on), or join a day already shown.
			const key = this.plugin.index.keyForPath(file.path);
			const offset = key ? this.walker.offsetFor(key) : null;
			section = offset !== null && this.walker.isVisible(offset) ? this.ensureSectionFor(offset) : undefined;
		}
		if (section) this.syncDay(section);
	}

	/**
	 * Re-reads which notes a loaded day holds after the vault changed under it,
	 * and reads the content of any it now shows for the first time.
	 */
	private syncDay(day: DaySection): void {
		const stale = day.syncEntries();
		this.unindexDay(day);
		this.indexDay(day);
		this.syncDateSeparators();
		for (const entry of stale) void entry.reload().then(() => this.editors.schedule());
		this.editors.schedule();
		this.find?.sectionsChanged();
	}

	/** Restores a date that became an empty, visible day after a delete or rename. */
	private ensureVisiblePath(path: string): DaySection | undefined {
		const key = this.plugin.index.keyForPath(path);
		if (!key) return undefined;
		const offset = this.walker.offsetFor(key);
		return this.walker.isVisible(offset) ? this.ensureSectionFor(offset) : undefined;
	}

	/**
	 * A day appearing or disappearing can un-exhaust an end of the journal, so
	 * loading is allowed to try again.
	 */
	private syncWithIndex(): boolean {
		const changed =
			this.plugin.index.version !== this.indexVersion ||
			this.plugin.filteredIndex.version !== this.filteredIndexVersion ||
			this.plugin.dayFiles.version !== this.dayFilesVersion ||
			this.plugin.reflections.version !== this.reflectionsVersion;
		if (!changed) return false;
		this.indexVersion = this.plugin.index.version;
		this.filteredIndexVersion = this.plugin.filteredIndex.version;
		this.dayFilesVersion = this.plugin.dayFiles.version;
		this.reflectionsVersion = this.plugin.reflections.version;
		this.exhausted = { start: false, end: false };
		return true;
	}

	/**
	 * Reflections on some days came, changed or went (every day's, for null),
	 * or one is being written. Only loaded days draw them; the resize anchor
	 * absorbs a card growing above the reader. A day without a note is
	 * brought in by its first reflection and hidden again after its last,
	 * while the journal leaves out empty days.
	 */
	private onReflectionsChanged(keys: string[] | null): void {
		if (!this.ready) return;
		this.syncWithIndex();
		const days = keys === null ? [...this.sections] : [];
		for (const key of keys ?? []) {
			const offset = this.walker.offsetFor(key);
			const day = this.sectionAt(offset) ?? (this.walker.isVisible(offset) ? this.ensureSectionFor(offset) : undefined);
			if (day) days.push(day);
		}
		let changed = false;
		for (const day of days) {
			day.refreshReflections();
			changed = day.refreshVisibility() || changed;
		}
		if (!changed) return;
		this.syncDateSeparators();
		this.find?.sectionsChanged();
	}

	/**
	 * A reflection being written that is at least partly in view: the reader
	 * is watching it, so the anchor lets it grow downwards.
	 */
	watchedReflection(): { section: DaySection; el: HTMLElement } | null {
		let view: DOMRect | null = null;
		for (const section of this.sections) {
			const el = section.writingReflection();
			if (!el) continue;
			view ??= this.scrollEl.getBoundingClientRect();
			const rect = el.getBoundingClientRect();
			if (rect.bottom > view.top && rect.top < view.bottom) return { section, el };
		}
		return null;
	}

	/** Moves the journal to a note a reflection cites, on its day. */
	revealNote(path: string): void {
		const key = this.plugin.index.keyForPath(path);
		if (!key) return;
		this.goToCommandDate(createMoment(key, DAY_KEY_FORMAT, true), false, path);
	}

	/**
	 * Files from some days came or went (every day's, for null). A sync can
	 * bring in thousands of files one event at a time, so the days are listed
	 * again once a frame rather than once a file.
	 */
	private onDayFilesChanged(keys: string[] | null): void {
		if (keys === null) this.changedFileDays = null;
		else for (const key of keys) this.changedFileDays?.add(key);
		this.scheduleRelist();
	}

	/** Lists changed files at the next frame; a build in flight asks again once it is done. */
	private scheduleRelist(): void {
		if (this.fileDaysFrame || !this.ready || this.changedFileDays?.size === 0) return;
		this.fileDaysFrame = window.requestAnimationFrame(() => {
			this.fileDaysFrame = 0;
			const changed = this.changedFileDays;
			this.changedFileDays = new Set();
			this.relistFiles(changed === null ? null : Array.from(changed));
		});
	}

	/**
	 * Lists the files again on the days already loaded among `keys` (all of
	 * them, for null), and brings in a day that only now has something to
	 * show, or hides one that no longer does.
	 */
	private relistFiles(keys: string[] | null): void {
		if (!this.ready) return;
		this.syncWithIndex();
		const days = keys === null ? [...this.sections] : [];
		for (const key of keys ?? []) {
			const offset = this.walker.offsetFor(key);
			const day = this.sectionAt(offset) ?? (this.walker.isVisible(offset) ? this.ensureSectionFor(offset) : undefined);
			if (day) days.push(day);
		}
		let changed = false;
		for (const day of days) {
			day.refreshFiles();
			changed = day.refreshVisibility() || changed;
		}
		if (!changed) return;
		this.syncDateSeparators();
		this.find?.sectionsChanged();
	}

	/**
	 * Materialises a day that falls inside the range already rendered. A new
	 * day starts empty and reads its notes straight after, unless the caller
	 * wants to wait for that itself (`read` false).
	 */
	private ensureSectionFor(offset: number, read = true): DaySection | undefined {
		if (!this.ready || !this.sections.length) return undefined;
		if (
			this.compareOffsets(offset, this.sections[0].offset) < 0 ||
			this.compareOffsets(offset, this.sections[this.sections.length - 1].offset) > 0
		) {
			return undefined; // outside the window - the scroll loader will reach it
		}

		let at = this.sections.findIndex((section) => this.compareOffsets(section.offset, offset) >= 0);
		if (at < 0) at = this.sections.length;
		if (this.sections[at]?.offset === offset) return this.sections[at];

		const section = this.createSection(offset);
		this.daysEl.insertBefore(section.el, this.sections[at]?.el ?? null);
		// Any growth once the notes are read is re-pinned by the resize observer.
		this.sections.splice(at, 0, section);
		this.syncDateSeparators();
		this.indexDay(section);
		this.resizeObserver?.observe(section.el);
		this.anchoring.settle();
		this.editors.schedule();
		if (read) void section.reload().then(() => this.editors.schedule());
		return section;
	}

	/**
	 * Within a day, notes are filtered one by one. A day reached by command
	 * shows every note, like the day itself.
	 */
	isVisibleEntry(day: DaySection, entry: NoteEntry): boolean {
		if (!entry.file || entry.hasFocus || day.offset === this.commandTargetOffset) return true;
		return this.plugin.filteredIndex.matchesPath(entry.file.path);
	}

	/** Keeps each rendered section aligned with the walker's visibility rules. */
	isVisibleDay(day: DaySection): boolean {
		// A command target is shown until it receives focus; focus then becomes the
		// transient display guard. Neither changes index membership, so leaving the
		// day restores normal filtering for future visits.
		return (
			day.hasFocus ||
			day.offset === this.commandTargetOffset ||
			(this.walker ? this.walker.isVisible(day.offset) : day.offset === 0)
		);
	}

	onDayFileChanged(day: DaySection, previousPath: string | null): void {
		if (previousPath && this.byPath.get(previousPath) === day) this.byPath.delete(previousPath);
		this.indexDay(day);
		this.syncDateSeparators();
	}

	onDayNoteCreated(file: TFile): void {
		this.attachFile(file);
	}

	onDayContentChanged(_day: DaySection): void {
		this.find?.sectionsChanged();
	}

	onDayFocusChanged(day: DaySection): void {
		if (!day.el.isConnected) return;
		if (!day.refreshVisibility()) return;
		this.syncDateSeparators();
		this.find?.sectionsChanged();
	}

	isFilesOpen(day: DaySection): boolean {
		return this.openFileLists.has(day.key);
	}

	setFilesOpen(day: DaySection, open: boolean): void {
		if (open) this.openFileLists.add(day.key);
		else this.openFileLists.delete(day.key);
	}

	onDayFocusSettled(day: DaySection): void {
		if (this.pendingFocusCenter !== day) return;
		if (
			!day.el.isConnected ||
			!day.hasFocus ||
			this.aimedHeight(day, this.pendingFocusEntry) > this.scrollEl.clientHeight
		) {
			this.clearPendingFocusCenter();
			return;
		}
		// The editor, any focus-offered template, and cursor reveal now have their
		// layout. Keep the pre-paint hold through one quiet period after this point.
		// A long note cannot be centred without hiding its insertion point, so its
		// cursor reveal stays authoritative instead.
		this.pendingFocusCenterReadyAt = performance.now();
		this.schedulePendingFocusCenter();
	}

	private revalidatePaths(): void {
		if (!this.ready) return;
		// Resolving every day's path is not free, so only do it when the vault's
		// daily-note configuration actually moved.
		const signature = JSON.stringify(this.plugin.daily.config());
		if (signature === this.configSignature) return;
		this.configSignature = signature;
		this.plugin.index.ensureCurrent();
		this.plugin.filteredIndex.ensureCurrent();
		// Lists every loaded day's files again itself, when it has to scan.
		this.plugin.dayFiles.ensureCurrent();
		this.syncWithIndex();

		for (const section of this.sections) {
			for (const entry of section.syncEntries()) void entry.reload().then(() => this.editors.schedule());
		}
		this.syncDateSeparators();
		this.indexPaths();
		this.editors.schedule();
		this.find?.sectionsChanged();
	}

	/* ------------------------------------------------------------ settings */

	private syncFilterButton(): void {
		// Settings can be saved from elsewhere before this view has a toolbar.
		this.toolbar?.setFilter(isFilterActive(this.plugin.settings));
	}

	/** Settings whose existing day DOM cannot adopt safely in place. */
	private rebuildSettingsSignature(): string {
		const settings = this.plugin.settings;
		return JSON.stringify({
			dateFormat: settings.dateFormat,
			folder: settings.folder,
			templatePath: settings.templatePath,
			multipleNotesPerDay: settings.multipleNotesPerDay,
			headerFormat: settings.headerFormat,
			headerStyle: settings.headerStyle,
			showMonthSeparators: settings.showMonthSeparators,
			groupDaysByYear: settings.groupDaysByYear,
			richEditor: settings.richEditor,
			hideEmptyDays: settings.hideEmptyDays,
			filterRules: settings.filterRules,
			daySortDirection: settings.daySortDirection,
			showDayFiles: settings.showDayFiles,
			dayFilesDate: settings.dayFilesDate,
			dayFilesProperty: settings.dayFilesProperty,
			dayFilesAttachments: settings.dayFilesAttachments,
			dayFilesExcluded: settings.dayFilesExcluded,
			// Days without a note come and go with their reflections.
			reflectionsEnabled: settings.reflectionsEnabled,
			reflectionFolder: settings.reflectionFolder,
		});
	}

	async onSettingsChanged(): Promise<void> {
		this.plugin.filteredIndex.ensureCurrent();
		this.syncWithIndex();
		this.syncFilterButton();
		this.yearProgress?.setMode(this.plugin.settings.yearProgress);
		this.yearProgress?.setDescending(this.sortStep() === -1);
		if (!this.ready) {
			// A build is in flight against the old values - dropping the change
			// here would leave the toolbar and the days disagreeing.
			this.settingsPending = true;
			return;
		}
		// Appearance settings do not change the editor or the day window. Repaint
		// their small metadata strips in place and let the resize anchor absorb
		// any height change without moving the reader.
		for (const section of this.sections) {
			section.refreshMetadata();
			section.refreshReflections();
		}
		const signature = this.rebuildSettingsSignature();
		if (signature === this.appliedSettingsSignature) {
			const previousMax = this.appliedMaxLoadedDays;
			this.appliedMaxLoadedDays = this.plugin.settings.maxLoadedDays;
			if (this.appliedMaxLoadedDays < previousMax) {
				// The cap is live: trim both physical ends as far as nearby/focused
				// protection allows, without replacing the reader's current window.
				this.trim("start");
				this.trim("end");
			}
			return;
		}
		// The editor kind, date format and hidden-day handling all affect every
		// day, so the honest answer is a rebuild - but around the day the
		// reader was on, not today, so their place in the journal survives.
		await this.rebuild(this.visibleDate());
	}
}
