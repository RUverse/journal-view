import { MarkdownView, Platform, Plugin, TFile, WorkspaceLeaf, debounce } from "obsidian";
import { DailyNoteResolver } from "./dailyNotes";
import { DayFileIndex } from "./dayFiles";
import { FILES_HOVER_SOURCE } from "./dayFilesList";
import { ShownDays } from "./dayWalk";
import { WorkspaceEditorBridge } from "./editor";
import { FilteredDailyNoteIndex, filterRulesSetting, hasIncludeFilter } from "./filter";
import { createMoment } from "./moment";
import type { Moment } from "./moment";
import { DAY_KEY_FORMAT, DailyNoteIndex } from "./noteIndex";
import type { DaySequence } from "./noteIndex";
import {
	DEFAULT_SETTINGS,
	JournalViewSettingTab,
	JournalViewSettings,
	LEGACY_FULL_HEADER_FORMAT,
	MONTH_SEPARATOR_DAY_FORMAT,
	DEFAULT_REFLECTION_SERVER,
	clampLoadedDays,
	clampReflectionContext,
	clampSaveDelay,
	reflectionFolderSetting,
	reflectionServerSetting,
	isYearProgressMode,
} from "./settings";
import type { DailyHeaderStyle, DayFilesDate, DaySortDirection, YearProgressMode } from "./settings";
import { JournalView, VIEW_TYPE_JOURNAL } from "./view";
import { JournalStatistics } from "./statistics";
import { FindCorpus } from "./findCorpus";
import { StatisticsView, VIEW_TYPE_STATISTICS } from "./statisticsView";
import { OllamaProvider } from "./reflection/ollama";
import type { ReflectionProvider } from "./reflection/provider";
import { ReflectionRunner } from "./reflection/runner";
import { ReflectionModal } from "./reflection/modal";
import type { ReflectionModalOptions } from "./reflection/modal";
import { presetsSetting } from "./reflection/presets";
import { ReflectionIndexStore } from "./reflection/semanticStore";
import { ReflectionStore } from "./reflection/store";
import type { StoredReflection } from "./reflection/store";

type EntryDirection = -1 | 0 | 1;

interface InitialJournalTarget {
	date: Moment;
	focusAtEnd: boolean;
	revealThroughFilters: boolean;
	/** The note to put the reader in, when the day has several. */
	path?: string;
}

export default class JournalViewPlugin extends Plugin {
	settings: JournalViewSettings = { ...DEFAULT_SETTINGS };
	daily!: DailyNoteResolver;
	index!: DailyNoteIndex;
	filteredIndex!: FilteredDailyNoteIndex;
	/** The files from each day, while the journal lists them. */
	dayFiles!: DayFileIndex;
	/** The days the journal shows while empty days are hidden. */
	shownDays!: ShownDays;
	statistics!: JournalStatistics;
	/** Note bodies journal-wide find has read, shared by every view. */
	findCorpus!: FindCorpus;
	/** The reflection notes, by the day they were made. */
	reflections!: ReflectionStore;
	/** Reflections being written. */
	reflectionRuns!: ReflectionRunner;
	/** The index a reflection's search by meaning reads, kept in a file in the plugin's folder. */
	reflectionIndex!: ReflectionIndexStore;
	/** The open Reflect window, which talks to this instance and so closes with it. */
	private reflectModal: ReflectionModal | null = null;
	readonly workspaceEditors = new WorkspaceEditorBridge(this.app);
	private dailyNoteActions = new Map<MarkdownView, HTMLElement>();
	private settingsTab: JournalViewSettingTab | null = null;
	/** No saved choice for Multiple notes per day, which the vault's format may still make. */
	private multipleNotesUnset = false;
	private filterControlListeners = new Set<() => void>();
	/** Navigation handed to journal views before Obsidian constructs them. */
	private initialTargets = new Map<WorkspaceLeaf, InitialJournalTarget>();

	private notifyViews = debounce(
		() => this.updateViews(),
		400,
		true,
	);

	private updateViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_STATISTICS)) {
			if (leaf.view instanceof StatisticsView) leaf.view.onSettingsChanged();
		}
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_JOURNAL)) {
			const view = leaf.view;
			if (view instanceof JournalView) void view.onSettingsChanged();
		}
	}

	/** Applies modal controls live without the settings tab's typing debounce. */
	notifyViewsImmediately(): void {
		this.updateViews();
	}

	/** Refreshes metadata filtering before open views read the new rule set. */
	notifyFiltersImmediately(): void {
		this.filteredIndex.ensureCurrent();
		this.syncFilterControls();
		this.updateViews();
	}

	/** Keeps the modal and settings-tab copies of the note-only toggle in sync. */
	onFilterControlsChanged(listener: () => void): () => void {
		this.filterControlListeners.add(listener);
		return () => this.filterControlListeners.delete(listener);
	}

	private syncFilterControls(): void {
		this.settingsTab?.syncFilterControls();
		for (const listener of this.filterControlListeners) listener();
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		this.daily = new DailyNoteResolver(this.app, () => this.settings);
		this.statistics = this.addChild(new JournalStatistics(this.app));
		this.findCorpus = this.addChild(new FindCorpus(this.app));
		this.index = new DailyNoteIndex(this.app, this.daily);
		// After the index, which it asks so a daily note is never taken for a reflection.
		this.reflections = this.addChild(new ReflectionStore(this.app, this));
		this.reflectionRuns = this.addChild(new ReflectionRunner(this));
		this.reflectionIndex = this.addChild(new ReflectionIndexStore(this));
		this.filteredIndex = new FilteredDailyNoteIndex(this.app, this.index, () => this.settings.filterRules);
		this.dayFiles = new DayFileIndex(
			this.app,
			this.index,
			this.daily,
			() => this.settings,
			(file) => this.reflections.isReflection(file),
		);
		// File history never makes an empty day eligible in note-only mode.
		// Include filters also cannot match a day without a note. A day keeps
		// its reflections in the journal either way.
		this.shownDays = new ShownDays(this.index, this.filteredIndex, () => {
			const others: DaySequence[] = [];
			if (this.settings.showDayFiles && !this.settings.hideEmptyDays && !hasIncludeFilter(this.settings)) {
				others.push(this.dayFiles);
			}
			if (this.settings.reflectionsEnabled) others.push(this.reflections);
			return others;
		});
		// onLayoutReady queues callbacks without returning an EventRef, so they
		// need an explicit guard when the plugin unloads before layout restoration.
		let layoutReadyCallbacksEnabled = true;
		this.register(() => {
			layoutReadyCallbacksEnabled = false;
		});

		// The index has to be registered before any view, so it is already up to
		// date by the time a view reacts to the same vault event.
		this.app.workspace.onLayoutReady(() => {
			if (!layoutReadyCallbacksEnabled) return;
			if (this.adoptInheritedWildcard()) void this.saveSettings();
			this.index.rebuild();
			this.filteredIndex.rebuild();
			this.dayFiles.rebuild();
			this.syncDailyNoteActions();
		});
		this.registerEvent(
			this.app.vault.on("create", (file) => {
				if (file instanceof TFile) {
					this.index.handleCreate(file);
					this.filteredIndex.ensureCurrent();
					this.dayFiles.update(file);
				}
			}),
		);
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile) this.dayFiles.update(file);
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				this.index.handleDelete(file.path);
				this.filteredIndex.ensureCurrent();
				this.dayFiles.remove(file.path);
			}),
		);
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				this.index.handleDelete(oldPath);
				if (file instanceof TFile) this.index.handleCreate(file);
				this.filteredIndex.ensureCurrent();
				this.dayFiles.update(file, oldPath);
				this.syncDailyNoteActions();
			}),
		);
		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				this.filteredIndex.handleMetadataChange(file);
				// A note's created date can come from one of its properties.
				this.dayFiles.update(file);
			}),
		);
		this.registerEvent(this.app.workspace.on("file-open", () => this.syncDailyNoteActions()));
		this.registerEvent(this.app.workspace.on("layout-change", () => this.syncDailyNoteActions()));
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => this.workspaceEditors.onActiveLeafChange(leaf)),
		);
		this.register(() => this.clearDailyNoteActions());

		this.registerView(VIEW_TYPE_JOURNAL, (leaf) => new JournalView(leaf, this));
		// Listed under Page preview, where it can be set to preview on hover.
		this.registerHoverLinkSource(FILES_HOVER_SOURCE, { display: "Journal files", defaultMod: true });
		this.registerView(VIEW_TYPE_STATISTICS, (leaf) => new StatisticsView(leaf, this));
		this.app.workspace.onLayoutReady(() => {
			if (!layoutReadyCallbacksEnabled || !this.settings.openJournalOnStartup) return;
			void this.activateView(false).catch((error: unknown) => {
				console.error("Journal View: could not open on startup", error);
			});
		});

		this.addRibbonIcon("notebook", "Open journal", () => void this.activateView());

		this.addCommand({
			id: "open",
			name: "Open",
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: "open-new-tab",
			name: "Open in a new tab",
			callback: () => void this.activateView(true),
		});
		this.addCommand({
			id: "statistics",
			name: "Statistics",
			callback: () => void this.openStatistics(),
		});

		this.addCommand({
			id: "create-reflection",
			name: "Create reflection",
			checkCallback: (checking) => {
				if (!this.settings.reflectionsEnabled || !Platform.isDesktop) return false;
				if (!checking) this.openReflectModal(() => void this.openJournalEntry(0));
				return true;
			},
		});

		this.addCommand({
			id: "go-to-today",
			name: "Go to today",
			callback: () => void this.openJournalEntry(0),
		});

		this.addCommand({
			id: "go-to-yesterday",
			name: "Go to yesterday",
			callback: () => void this.openJournalEntry(-1),
		});

		this.addCommand({
			id: "go-to-tomorrow",
			name: "Go to tomorrow",
			callback: () => void this.openJournalEntry(1),
		});

		this.settingsTab = new JournalViewSettingTab(this.app, this);
		this.addSettingTab(this.settingsTab);
	}

	onunload(): void {
		this.reflectModal?.close();
		// Views clean themselves up in onClose; make sure nothing typed in the
		// last moment is lost when the plugin is disabled or reloaded.
		const flushes: Promise<void>[] = [];
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_JOURNAL)) {
			const view = leaf.view;
			if (view instanceof JournalView) flushes.push(view.flushAll());
		}
		void Promise.all(flushes).catch((error: unknown) => {
			console.error("Journal View: could not flush all pending edits during unload", error);
		});
	}

	/** The model server reflections talk to, as currently configured. */
	reflectionProvider(): ReflectionProvider {
		return new OllamaProvider(this.settings.reflectionServer);
	}

	/**
	 * Opens the Reflect window, whose reflection is written under today.
	 * `onStart` follows it there, for a window opened outside the journal.
	 */
	openReflectModal(onStart?: () => void): void {
		this.showReflectModal({ onStart });
	}

	/** Opens the Reflect window on a reflection, to change its question or its model and ask it again. */
	openRegenerateModal(reflection: StoredReflection): void {
		this.showReflectModal({ regenerate: reflection });
	}

	private showReflectModal(options: ReflectionModalOptions): void {
		this.reflectModal?.close();
		const modal = new ReflectionModal(this.app, this, {
			...options,
			onClose: () => {
				if (this.reflectModal === modal) this.reflectModal = null;
			},
		});
		this.reflectModal = modal;
		modal.open();
	}

	async openStatistics(): Promise<void> {
		const workspace = this.app.workspace;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_STATISTICS)[0];
		if (!leaf) {
			leaf = workspace.getLeaf(true);
			await leaf.setViewState({ type: VIEW_TYPE_STATISTICS, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	/** Opens the journal, on `date` when given, and on the note at `path` in it. */
	async activateView(
		forceNewTab = false,
		date?: Moment,
		focusAtEnd = false,
		revealThroughFilters = false,
		path?: string,
	): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_JOURNAL);

		let leaf: WorkspaceLeaf;
		let created = false;
		if (existing.length > 0 && !forceNewTab) {
			leaf = existing[0];
		} else {
			leaf = workspace.getLeaf(true);
			created = true;
			if (date) {
				this.initialTargets.set(leaf, {
					date: date.clone().startOf("day"),
					focusAtEnd,
					revealThroughFilters,
					path,
				});
			}
			try {
				await leaf.setViewState({ type: VIEW_TYPE_JOURNAL, active: true });
			} finally {
				// The view normally consumes this during construction; also clear it
				// when construction fails so a leaf is never left holding stale state.
				this.initialTargets.delete(leaf);
			}
		}
		await workspace.revealLeaf(leaf);
		if (date && !created && leaf.view instanceof JournalView) {
			if (revealThroughFilters) leaf.view.goToCommandDate(date, true, path);
			else leaf.view.goToDate(date, true, path);
		}
	}

	/** Consumed by a JournalView constructor so its first build uses the target. */
	consumeInitialTarget(leaf: WorkspaceLeaf): InitialJournalTarget | undefined {
		const target = this.initialTargets.get(leaf);
		this.initialTargets.delete(leaf);
		return target;
	}

	private async openJournalEntry(direction: EntryDirection): Promise<void> {
		const date = this.entryDate(direction);
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_JOURNAL);
		const active = workspace.getActiveViewOfType(JournalView);
		const leaf = active?.leaf ?? existing[0];
		if (!leaf) {
			await this.activateView(false, date, true, direction !== 0);
			return;
		}

		await workspace.revealLeaf(leaf);
		const view = leaf.view;
		if (!(view instanceof JournalView)) return;
		if (direction === 0) view.goToToday(true);
		else view.goToCommandDate(date, true);
	}

	private entryDate(direction: EntryDirection): Moment {
		return createMoment().startOf("day").add(direction, "days");
	}

	/** Keeps a native view-header action on every open daily-note pane. */
	private syncDailyNoteActions(): void {
		const open = new Set<MarkdownView>();
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) return;
			open.add(view);

			const isDailyNote = !!view.file && this.index.keyForPath(view.file.path) !== null;
			const action = this.dailyNoteActions.get(view);
			if (!isDailyNote) {
				action?.remove();
				this.dailyNoteActions.delete(view);
				return;
			}
			if (action?.isConnected) return;
			action?.remove();

			const added = view.addAction("notebook", "Open this day in journal", () => {
				void this.openDailyNoteInJournal(view);
			});
			this.dailyNoteActions.set(view, added);
		});

		for (const [view, action] of this.dailyNoteActions) {
			if (open.has(view)) continue;
			action.remove();
			this.dailyNoteActions.delete(view);
		}
	}

	private clearDailyNoteActions(): void {
		for (const action of this.dailyNoteActions.values()) action.remove();
		this.dailyNoteActions.clear();
	}

	/** Opens the journal on the day of the note in `view`, in that very note. */
	private async openDailyNoteInJournal(view: MarkdownView): Promise<void> {
		const path = view.file?.path;
		const key = path ? this.index.keyForPath(path) : null;
		if (!key) return;
		const date = createMoment(key, DAY_KEY_FORMAT, true);
		if (!date.isValid()) return;
		await this.activateView(false, date, false, false, path);
	}

	async loadSettings(): Promise<void> {
		const saved: unknown = await this.loadData();
		this.multipleNotesUnset = !isRecord(saved) || typeof saved.multipleNotesPerDay !== "boolean";
		if (!isRecord(saved)) {
			this.settings = { ...DEFAULT_SETTINGS, filterRules: [], displayProperties: [] };
			return;
		}
		this.settings = {
			...dateFormatSettings(saved),
			folder: stringSetting(saved.folder, DEFAULT_SETTINGS.folder),
			templatePath: stringSetting(saved.templatePath, DEFAULT_SETTINGS.templatePath),
			headerFormat: headerFormatSetting(saved.headerFormat, typeof saved.showMonthSeparators === "boolean"),
			headerStyle: headerStyleSetting(saved.headerStyle),
			showMonthSeparators: booleanSetting(
				saved.showMonthSeparators,
				DEFAULT_SETTINGS.showMonthSeparators,
			),
			groupDaysByYear: booleanSetting(
				saved.groupDaysByYear,
				booleanSetting(saved.showYearSeparators, DEFAULT_SETTINGS.groupDaysByYear),
			),
			yearProgress: yearProgressSetting(saved.yearProgress),
			saveDelay: saveDelaySetting(saved.saveDelay),
			maxLoadedDays: loadedDaysSetting(saved.maxLoadedDays),
			richEditor: booleanSetting(saved.richEditor, DEFAULT_SETTINGS.richEditor),
			focusTodayOnOpen: booleanSetting(saved.focusTodayOnOpen, DEFAULT_SETTINGS.focusTodayOnOpen),
			openJournalOnStartup: booleanSetting(
				saved.openJournalOnStartup,
				DEFAULT_SETTINGS.openJournalOnStartup,
			),
			hideEmptyDays: booleanSetting(saved.hideEmptyDays, DEFAULT_SETTINGS.hideEmptyDays),
			filterRules: filterRulesSetting(saved.filterRules),
			showTags: booleanSetting(saved.showTags, DEFAULT_SETTINGS.showTags),
			displayProperties: propertyNamesSetting(saved.displayProperties),
			daySortDirection: daySortDirectionSetting(saved.daySortDirection),
			showDayFiles: booleanSetting(saved.showDayFiles, DEFAULT_SETTINGS.showDayFiles),
			dayFilesDate: dayFilesDateSetting(saved.dayFilesDate),
			dayFilesProperty: stringSetting(saved.dayFilesProperty, DEFAULT_SETTINGS.dayFilesProperty).trim(),
			dayFilesAttachments: booleanSetting(saved.dayFilesAttachments, DEFAULT_SETTINGS.dayFilesAttachments),
			dayFilesExcluded: stringSetting(saved.dayFilesExcluded, DEFAULT_SETTINGS.dayFilesExcluded),
			reflectionsEnabled: booleanSetting(saved.reflectionsEnabled, DEFAULT_SETTINGS.reflectionsEnabled),
			reflectionServer: reflectionServerSetting(stringSetting(saved.reflectionServer, DEFAULT_REFLECTION_SERVER)),
			reflectionModel: stringSetting(saved.reflectionModel, DEFAULT_SETTINGS.reflectionModel).trim(),
			reflectionFolder: reflectionFolderSetting(stringSetting(saved.reflectionFolder, DEFAULT_SETTINGS.reflectionFolder)),
			reflectionMaxContext:
				typeof saved.reflectionMaxContext === "number" && Number.isFinite(saved.reflectionMaxContext)
					? clampReflectionContext(saved.reflectionMaxContext)
					: DEFAULT_SETTINGS.reflectionMaxContext,
			reflectionSemantic: booleanSetting(saved.reflectionSemantic, DEFAULT_SETTINGS.reflectionSemantic),
			reflectionSemanticIgnored: booleanSetting(saved.reflectionSemanticIgnored, DEFAULT_SETTINGS.reflectionSemanticIgnored),
			reflectionEmbeddingModel: stringSetting(saved.reflectionEmbeddingModel, DEFAULT_SETTINGS.reflectionEmbeddingModel).trim(),
			reflectionPresets: presetsSetting(saved.reflectionPresets),
		};
	}

	/**
	 * Journal View 1.4.0 also read a `*` at the end of the vault's own date
	 * format, when its own was left empty. Turns Multiple notes per day on for
	 * such a vault, once; the other plugins' settings that format can come from
	 * are only certain to be loaded once the layout is ready.
	 */
	private adoptInheritedWildcard(): boolean {
		if (!this.multipleNotesUnset || this.settings.dateFormat) return false;
		this.multipleNotesUnset = false;
		if (!this.daily.inherited().format.trim().endsWith("*")) return false;
		this.settings.multipleNotesPerDay = true;
		return true;
	}

	async saveSettings(scheduleViewUpdate = true): Promise<void> {
		this.syncFilterControls();
		await this.saveData(this.settings);
		this.filteredIndex?.ensureCurrent();
		this.dayFiles?.ensureCurrent();
		this.reflections?.ensureCurrent();
		this.syncDailyNoteActions();
		if (scheduleViewUpdate) this.notifyViews();
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function stringSetting(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

/**
 * Reads the date format, and whether a day takes in several notes. Journal
 * View 1.4.0 turned that on with a `*` at the end of the date format; such a
 * format is migrated to the plain one with the setting on.
 */
function dateFormatSettings(
	saved: Record<string, unknown>,
): Pick<JournalViewSettings, "dateFormat" | "multipleNotesPerDay"> {
	const format = stringSetting(saved.dateFormat, DEFAULT_SETTINGS.dateFormat).trim();
	const wildcard = format.endsWith("*");
	return {
		dateFormat: wildcard ? format.slice(0, -1).trimEnd() : format,
		multipleNotesPerDay: booleanSetting(
			saved.multipleNotesPerDay,
			wildcard || DEFAULT_SETTINGS.multipleNotesPerDay,
		),
	};
}

/** Migrates the interim header defaults once, while preserving later choices. */
function headerFormatSetting(value: unknown, hasGroupingSetting: boolean): string {
	const format = stringSetting(value, DEFAULT_SETTINGS.headerFormat);
	if (!hasGroupingSetting && (format === LEGACY_FULL_HEADER_FORMAT || format === MONTH_SEPARATOR_DAY_FORMAT)) {
		return DEFAULT_SETTINGS.headerFormat;
	}
	return format;
}

function headerStyleSetting(value: unknown): DailyHeaderStyle {
	return value === "h1" || value === "hidden" ? value : DEFAULT_SETTINGS.headerStyle;
}

function yearProgressSetting(value: unknown): YearProgressMode {
	return isYearProgressMode(value) ? value : DEFAULT_SETTINGS.yearProgress;
}

function saveDelaySetting(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SETTINGS.saveDelay;
	return clampSaveDelay(value);
}

function loadedDaysSetting(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SETTINGS.maxLoadedDays;
	return clampLoadedDays(value);
}

function booleanSetting(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function propertyNamesSetting(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const names: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item !== "string") continue;
		const name = item.trim();
		const key = name.toLocaleLowerCase();
		if (!name || key === "tags" || seen.has(key)) continue;
		seen.add(key);
		names.push(name);
	}
	return names;
}

function daySortDirectionSetting(value: unknown): DaySortDirection {
	return value === "descending" ? "descending" : DEFAULT_SETTINGS.daySortDirection;
}

function dayFilesDateSetting(value: unknown): DayFilesDate {
	return value === "modified" || value === "both" ? value : DEFAULT_SETTINGS.dayFilesDate;
}
