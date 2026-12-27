import { App, PluginSettingTab, Setting, normalizePath, requireApiVersion } from "obsidian";
import type { SettingDefinition, SettingDefinitionItem, ToggleComponent } from "obsidian";
import type { VaultDailyConfig } from "./dailyNotes";
import type { ReflectionPreset } from "./reflection/presets";
import type JournalViewPlugin from "./main";

export const MIN_SAVE_DELAY = 200;
export const MAX_SAVE_DELAY = 3000;
const SAVE_DELAY_STEP = 100;
export const MIN_LOADED_DAYS = 20;
export const MAX_LOADED_DAYS = 120;
const LOADED_DAYS_STEP = 5;
export const MONTH_SEPARATOR_DAY_FORMAT = "dddd, D";
export const DEFAULT_REFLECTION_SERVER = "http://127.0.0.1:11434";
export const MIN_REFLECTION_CONTEXT = 4096;
export const MAX_REFLECTION_CONTEXT = 131072;
export const REFLECTION_CONTEXT_STEP = 4096;
export const LEGACY_FULL_HEADER_FORMAT = "dddd, D MMMM YYYY";

export type DaySortDirection = "ascending" | "descending";
export type DailyHeaderStyle = "subtle" | "h1" | "hidden";
/** Which of a file's dates puts it under a day. */
export type DayFilesDate = "created" | "modified" | "both";
/**
 * Which side of the journal column the year's month lines sit on. The
 * experimental mode puts them on the left and names the months.
 */
export type YearProgressMode = "left" | "right" | "experimental" | "hidden";
export type JournalFilterMode = "include" | "exclude";
export type JournalFilterValue = string | number | boolean;

export type JournalFilterRule =
	| { kind: "tag"; mode: JournalFilterMode; tag: string }
	| {
			kind: "property";
			mode: JournalFilterMode;
			property: string;
			value: JournalFilterValue;
	  };

export interface JournalViewSettings {
	/** Overrides the daily-note date format. Empty = inherit from the vault. */
	dateFormat: string;
	/** Overrides the daily-note folder. Empty = inherit from the vault. */
	folder: string;
	/** Overrides the daily-note template. Empty = inherit from the vault. */
	templatePath: string;
	/** Notes named with more after the date join that day, and each day can be given more. */
	multipleNotesPerDay: boolean;
	/** How the date is written in each day's header. */
	headerFormat: string;
	/** How prominently each day's date is displayed. */
	headerStyle: DailyHeaderStyle;
	/** Show month/year once above a group rather than inside every day. */
	showMonthSeparators: boolean;
	/** Group rendered days beneath year boundary headings. */
	groupDaysByYear: boolean;
	/** Where the year progress indicator sits beside the journal, when there is room. */
	yearProgress: YearProgressMode;
	/** Milliseconds of inactivity before an edited day is written to disk. */
	saveDelay: number;
	/** Target maximum number of day sections kept in the timeline. */
	maxLoadedDays: number;
	/** Use Obsidian's own markdown editor inside the journal (live preview). */
	richEditor: boolean;
	/** Put the cursor in today's note when the view opens. */
	focusTodayOnOpen: boolean;
	/** Open or reveal the journal after Obsidian restores the workspace. */
	openJournalOnStartup: boolean;
	/** Show only days that have a note (today always shows). */
	hideEmptyDays: boolean;
	/** Tag and property rules that decide which existing notes are visible. */
	filterRules: JournalFilterRule[];
	/** Show frontmatter tags above each existing note's body. */
	showTags: boolean;
	/** Frontmatter property names shown above each existing note's body. */
	displayProperties: string[];
	/** Chronological direction in which days are laid out. */
	daySortDirection: DaySortDirection;
	/** List the files from each day at the bottom of the day. */
	showDayFiles: boolean;
	/** Which of a file's dates puts it under a day. */
	dayFilesDate: DayFilesDate;
	/** Note property holding the date a note was created, used instead of the file's. Empty = file dates. */
	dayFilesProperty: string;
	/** Also list attachments, not only notes, canvases and bases. */
	dayFilesAttachments: boolean;
	/** Comma-separated folders whose files are left out of the lists. */
	dayFilesExcluded: string;
	/**
	 * Reflection: today's Reflect button, on desktop, and the reflections in
	 * the journal. Off until turned on, since it needs Ollama and a large
	 * model. The rest of its settings are set in the Reflect window.
	 */
	reflectionsEnabled: boolean;
	/** Where Ollama answers, which reflections send the notes they read to. */
	reflectionServer: string;
	/** The model reflections use. Empty = the suggested one when installed, else the first that can use tools. */
	reflectionModel: string;
	/** Folder that holds the reflection notes. */
	reflectionFolder: string;
	/** The most context a reflection asks a model for, in tokens. */
	reflectionMaxContext: number;
	/**
	 * Lets a reflection's search also go by meaning: an embedding model turns
	 * the notes into vectors, kept in an index file in the plugin's folder.
	 */
	reflectionSemantic: boolean;
	/** Set once the reader ignored the Reflect window's suggestion of search by meaning, or turned it off. */
	reflectionSemanticIgnored: boolean;
	/** The embedding model search by meaning uses. Empty = the suggested one when installed, else the first. */
	reflectionEmbeddingModel: string;
	/** The presets, in order. Null until the reader changes them: the built-in ones, as shipped. */
	reflectionPresets: ReflectionPreset[] | null;
}

export const DEFAULT_SETTINGS: JournalViewSettings = {
	dateFormat: "",
	folder: "",
	templatePath: "",
	multipleNotesPerDay: false,
	headerFormat: "dddd, D MMMM",
	headerStyle: "subtle",
	showMonthSeparators: false,
	groupDaysByYear: true,
	yearProgress: "left",
	// Obsidian debounces its own `TextFileView.requestSave` by the same amount,
	// so an edited day reaches disk as often as the note would in a normal pane.
	saveDelay: 2000,
	maxLoadedDays: 60,
	richEditor: true,
	focusTodayOnOpen: true,
	openJournalOnStartup: false,
	hideEmptyDays: true,
	filterRules: [],
	showTags: false,
	displayProperties: [],
	daySortDirection: "ascending",
	showDayFiles: false,
	dayFilesDate: "created",
	dayFilesProperty: "",
	dayFilesAttachments: false,
	dayFilesExcluded: "",
	reflectionsEnabled: false,
	reflectionServer: DEFAULT_REFLECTION_SERVER,
	reflectionModel: "",
	reflectionFolder: "Reflections",
	reflectionMaxContext: 32768,
	reflectionSemantic: false,
	reflectionSemanticIgnored: false,
	reflectionEmbeddingModel: "",
	reflectionPresets: null,
};

export const YEAR_PROGRESS_OPTIONS: Record<YearProgressMode, string> = {
	left: "Left",
	right: "Right",
	experimental: "Experimental",
	hidden: "Hidden",
};

export function isYearProgressMode(value: unknown): value is YearProgressMode {
	return typeof value === "string" && Object.keys(YEAR_PROGRESS_OPTIONS).includes(value);
}

type SettingKey = keyof JournalViewSettings;
type TextSettingKey = "headerFormat" | "dayFilesProperty" | "dayFilesExcluded";
type InheritedSettingKey = "dateFormat" | "folder" | "templatePath";
type ToggleSettingKey =
	| "multipleNotesPerDay"
	| "richEditor"
	| "focusTodayOnOpen"
	| "openJournalOnStartup"
	| "hideEmptyDays"
	| "showMonthSeparators"
	| "groupDaysByYear"
	| "showDayFiles"
	| "dayFilesAttachments"
	| "reflectionsEnabled";

interface JournalSettingBase {
	name: string;
	desc: string;
	searchable?: boolean;
}

interface JournalInfoSetting extends JournalSettingBase {
	control?: never;
	/** Works the text out as the row is drawn, so it never shows a stale value. */
	describe?: () => string;
}

interface JournalTextSetting extends JournalSettingBase {
	control: { type: "text"; key: TextSettingKey; placeholder: string };
}

/** A field that follows the vault's daily-note settings while it is left empty. */
interface JournalInheritedSetting extends JournalSettingBase {
	control: {
		type: "inherited";
		key: InheritedSettingKey;
		/** The vault's value the field follows while empty. */
		inherited: (vault: VaultDailyConfig) => string;
		/** Placeholder when the vault has no value either. */
		emptyLabel: string;
	};
}

interface JournalToggleSetting extends JournalSettingBase {
	control: { type: "toggle"; key: ToggleSettingKey };
}

interface JournalSliderSetting extends JournalSettingBase {
	control: {
		type: "slider";
		key: "saveDelay" | "maxLoadedDays";
		min: number;
		max: number;
		step: number;
	};
}

type JournalDropdownControl =
	| {
			type: "dropdown";
			key: "daySortDirection";
			options: Record<DaySortDirection, string>;
	  }
	| {
			type: "dropdown";
			key: "headerStyle";
			options: Record<DailyHeaderStyle, string>;
	  }
	| {
			type: "dropdown";
			key: "dayFilesDate";
			options: Record<DayFilesDate, string>;
	  }
	| {
			type: "dropdown";
			key: "yearProgress";
			options: Record<YearProgressMode, string>;
	  };

interface JournalDropdownSetting extends JournalSettingBase {
	control: JournalDropdownControl;
}

type JournalSetting =
	| JournalInfoSetting
	| JournalTextSetting
	| JournalInheritedSetting
	| JournalToggleSetting
	| JournalSliderSetting
	| JournalDropdownSetting;

interface JournalSettingGroup {
	type: "group";
	heading: string;
	items: JournalSetting[];
}

interface LegacySliderTooltip {
	setDynamicTooltip(): void;
}

export class JournalViewSettingTab extends PluginSettingTab {
	private hideEmptyToggle: ToggleComponent | null = null;

	constructor(app: App, private plugin: JournalViewPlugin) {
		super(app, plugin);
	}

	/**
	 * Declarative settings used in Obsidian 1.13+. Obsidian keeps these for as
	 * long as the plugin is loaded, so rows showing the vault's daily-note
	 * settings draw themselves, working those values out each time.
	 */
	getSettingDefinitions(): SettingDefinitionItem<SettingKey>[] {
		return this.definitions().map((group) => ({
			...group,
			items: group.items.map((item) => this.toDefinition(item)),
		}));
	}

	private toDefinition(item: JournalSetting): SettingDefinition<SettingKey> {
		const { name, desc } = item;
		if (isInheritedSetting(item)) {
			const control = item.control;
			return { name, desc, render: (setting) => this.renderInherited(setting.setName(name).setDesc(desc), control) };
		}
		const describe = !item.control ? item.describe : undefined;
		if (describe) {
			return {
				name,
				desc,
				searchable: item.searchable,
				render: (setting) => void setting.setName(name).setDesc(describe()),
			};
		}
		return item;
	}

	private definitions(): JournalSettingGroup[] {
		return [
			{
				type: "group",
				heading: "Daily notes",
				items: [
					{
						name: "Current configuration",
						desc: "Leave the fields below empty to follow your vault's daily-note settings.",
						describe: () => this.describeConfiguration(),
						searchable: false,
					},
					{
						name: "Date format",
						desc:
							"Moment.js format used for the file name of each day. Include a time, such as " +
							"YYYY-MM-DD HHmm, to keep several notes a day.",
						control: {
							type: "inherited",
							key: "dateFormat",
							inherited: (vault) => vault.format,
							emptyLabel: "YYYY-MM-DD",
						},
					},
					{
						name: "Folder",
						desc: "Folder that holds the daily notes.",
						control: {
							type: "inherited",
							key: "folder",
							inherited: (vault) => vault.folder,
							emptyLabel: "vault root",
						},
					},
					{
						name: "Template",
						desc: "Applied to every note this view creates, including when you write in an empty day.",
						control: {
							type: "inherited",
							key: "templatePath",
							inherited: (vault) => vault.template,
							emptyLabel: "none",
						},
					},
					{
						name: "Multiple notes per day",
						desc:
							"Also show notes named with more after the date, such as 2026-08-16 Birthday, under " +
							"that day. Today gets a button that adds another note, and selecting the text after " +
							"a note's date renames it.",
						control: { type: "toggle", key: "multipleNotesPerDay" },
					},
				],
			},
			{
				type: "group",
				heading: "Display",
				items: [
					{
						name: "Day order",
						desc: "Choose which dates appear first in the journal.",
						control: {
							type: "dropdown",
							key: "daySortDirection",
							options: { ascending: "Oldest to newest", descending: "Newest to oldest" },
						},
					},
					{
						name: "Daily header format",
						desc: "Moment.js format used for each day's header.",
						control: {
							type: "text",
							key: "headerFormat",
							placeholder: DEFAULT_SETTINGS.headerFormat,
						},
					},
					{
						name: "Daily header style",
						desc: "Choose how prominently each day's date appears.",
						control: {
							type: "dropdown",
							key: "headerStyle",
							options: { subtle: "Subtle", h1: "H1", hidden: "Hidden" },
						},
					},
					{
						name: "Group days by year",
						desc: "Show a centered year heading when consecutive visible days cross a year boundary.",
						control: { type: "toggle", key: "groupDaysByYear" },
					},
					{
						name: "Group days by month",
						desc: "Show month and year once above the first visible day of each month.",
						control: { type: "toggle", key: "showMonthSeparators" },
					},
					{
						name: "Year progress",
						desc:
							"Show twelve month lines beside the journal that mark the month you are reading, " +
							"like a scrollbar for the year; select a month to go to its first note. Experimental " +
							"puts them on the left with the months named. They appear only when the pane is wide enough.",
						control: {
							type: "dropdown",
							key: "yearProgress",
							options: YEAR_PROGRESS_OPTIONS,
						},
					},
					{
						name: "Focus today on open",
						desc: "Automatically place the insertion point in today's note when the journal opens.",
						control: { type: "toggle", key: "focusTodayOnOpen" },
					},
					{
						name: "Only show days that have a note",
						desc:
							"Days with no note are skipped entirely, so the journal jumps from one note to the next. " +
							"Today is always shown, and so are days with files while files from each day are shown. " +
							"When off, every day appears, faded until you type in it.",
						control: { type: "toggle", key: "hideEmptyDays" },
					},
				],
			},
			{
				type: "group",
				heading: "File modification history",
				items: [
					{
						name: "Show file modification history",
						desc:
							"List the files created or last edited on each day at the bottom of the day, folded into " +
							"one line until you open it. Days that only have files appear in the journal too, " +
							"unless an include filter is active.",
						control: { type: "toggle", key: "showDayFiles" },
					},
					{
						name: "Date",
						desc:
							"Which of a file's dates puts it under a day. A file only keeps its last edit, so " +
							"last edited moves it to the latest day it changed.",
						control: {
							type: "dropdown",
							key: "dayFilesDate",
							options: {
								created: "Created",
								modified: "Last edited",
								both: "Created and last edited",
							},
						},
					},
					{
						name: "Created date property",
						desc:
							"A note property holding the date the note was created, used instead of the file's " +
							"own date, which Sync, git and copying a vault can reset. Leave empty to use file dates.",
						control: { type: "text", key: "dayFilesProperty", placeholder: "created" },
					},
					{
						name: "Include attachments",
						desc: "Also list images, PDFs and other files. Notes, canvases and bases are always listed.",
						control: { type: "toggle", key: "dayFilesAttachments" },
					},
					{
						name: "Excluded folders",
						desc:
							"Folders whose files are left out, separated by commas. Daily notes, templates and " +
							"Obsidian's excluded files are always left out.",
						control: { type: "text", key: "dayFilesExcluded", placeholder: "Archive, Attachments" },
					},
				],
			},
			{
				type: "group",
				heading: "Reflections",
				items: [
					{
						name: "Reflections",
						desc:
							"A Reflect button next to today's card asks an Ollama model on your computer about your " +
							"journal, and each reflection is saved as a note and shown on its day. It needs Ollama, a " +
							"separate app, and an Ollama model: gemma4:26b or a bigger one is recommended, with at least " +
							"32 GB of unified or video memory. The button is desktop only; its window helps set up " +
							"Ollama, and holds the model and presets.",
						control: { type: "toggle", key: "reflectionsEnabled" },
					},
				],
			},
			{
				type: "group",
				heading: "Startup",
				items: [
					{
						name: "Open journal on startup",
						desc: "Open or reveal Journal View after Obsidian restores the workspace.",
						control: { type: "toggle", key: "openJournalOnStartup" },
					},
				],
			},
			{
				type: "group",
				heading: "Advanced",
				items: [
					{
						name: "Rich editor",
						desc:
							"Use Obsidian's own markdown editor (live preview, links, formatting) for each day. " +
							"Turn off to fall back to a plain text editor.",
						control: { type: "toggle", key: "richEditor" },
					},
					{
						name: "Autosave delay",
						desc:
							"Milliseconds of inactivity before an edited day is written to disk. " +
							"Leaving a day always saves it at once.",
						control: {
							type: "slider",
							key: "saveDelay",
							min: MIN_SAVE_DELAY,
							max: MAX_SAVE_DELAY,
							step: SAVE_DELAY_STEP,
						},
					},
					{
						name: "Days kept loaded",
						desc:
							"Target maximum number of days kept in the timeline. Lower values use less memory " +
							"but reload days sooner. Focused and nearby days may temporarily exceed the target.",
						control: {
							type: "slider",
							key: "maxLoadedDays",
							min: MIN_LOADED_DAYS,
							max: MAX_LOADED_DAYS,
							step: LOADED_DAYS_STEP,
						},
					},
				],
			},
		];
	}

	getControlValue(key: string): unknown {
		return isSettingKey(key) ? this.plugin.settings[key] : undefined;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (!isSettingKey(key)) return;
		let changed = false;
		switch (key) {
			case "dateFormat":
			case "folder":
			case "templatePath":
				if (typeof value === "string") {
					this.plugin.settings[key] = value.trim();
					changed = true;
				}
				break;
			case "headerFormat":
				if (typeof value === "string") {
					this.plugin.settings[key] = value.trim() || DEFAULT_SETTINGS.headerFormat;
					changed = true;
				}
				break;
			case "dayFilesProperty":
			case "dayFilesExcluded":
				if (typeof value === "string") {
					this.plugin.settings[key] = value.trim();
					changed = true;
				}
				break;
			case "dayFilesDate":
				if (value === "created" || value === "modified" || value === "both") {
					this.plugin.settings[key] = value;
					changed = true;
				}
				break;
			case "saveDelay":
				if (typeof value === "number" && Number.isFinite(value)) {
					this.plugin.settings[key] = clampSaveDelay(value);
					changed = true;
				}
				break;
			case "maxLoadedDays":
				if (typeof value === "number" && Number.isFinite(value)) {
					this.plugin.settings[key] = clampLoadedDays(value);
					changed = true;
				}
				break;
			case "daySortDirection":
				if (value === "ascending" || value === "descending") {
					this.plugin.settings[key] = value;
					changed = true;
				}
				break;
			case "headerStyle":
				if (value === "subtle" || value === "h1" || value === "hidden") {
					this.plugin.settings[key] = value;
					changed = true;
				}
				break;
			case "yearProgress":
				if (isYearProgressMode(value)) {
					this.plugin.settings[key] = value;
					changed = true;
				}
				break;
			case "multipleNotesPerDay":
			case "richEditor":
			case "focusTodayOnOpen":
			case "openJournalOnStartup":
			case "hideEmptyDays":
			case "showMonthSeparators":
			case "groupDaysByYear":
			case "showDayFiles":
			case "dayFilesAttachments":
			case "reflectionsEnabled":
				if (typeof value === "boolean") {
					this.plugin.settings[key] = value;
					changed = true;
				}
				break;
		}
		if (changed) await this.plugin.saveSettings();
	}

	display(): void {
		const { containerEl } = this;
		this.hideEmptyToggle = null;
		containerEl.empty();
		for (const group of this.definitions()) {
			new Setting(containerEl).setName(group.heading).setHeading();
			for (const definition of group.items) this.renderSetting(definition);
		}
	}

	private describeConfiguration(): string {
		const resolved = this.plugin.daily.config();
		return (
			`Leave the fields below empty to follow your vault's daily-note settings. ` +
			`Currently resolving to: format "${resolved.format}", ` +
			`folder "${resolved.folder || "/"}"` +
			(resolved.template ? `, template "${resolved.template}".` : ".")
		);
	}

	/**
	 * A field that follows the vault's daily-note settings while it is empty.
	 * Its placeholder shows the value it follows. Clicking into the empty field
	 * fills that value in, ready to adjust; leaving it unchanged empties it
	 * again, so it goes on following the vault rather than copying it.
	 */
	private renderInherited(setting: Setting, control: JournalInheritedSetting["control"]): void {
		const inherited = control.inherited(this.plugin.daily.inherited());
		setting.addText((text) => {
			const input = text.inputEl;
			let offered: string | null = null;
			text
				.setPlaceholder(inherited || control.emptyLabel)
				.setValue(this.plugin.settings[control.key])
				.onChange((value) => this.setControlValue(control.key, value));
			input.addEventListener("focus", () => {
				if (input.value || !inherited) return;
				offered = inherited;
				input.value = inherited;
				input.setSelectionRange(inherited.length, inherited.length);
			});
			input.addEventListener("blur", () => {
				const unchanged = offered !== null && input.value.trim() === offered;
				offered = null;
				if (!unchanged) return;
				input.value = "";
				// Edits that came back round to the vault's value would otherwise
				// leave it saved as an override that no longer follows the vault.
				if (this.plugin.settings[control.key]) void this.setControlValue(control.key, "");
			});
		});
	}

	private renderSetting(definition: JournalSetting): void {
		if (!definition.control) {
			this.containerEl.createEl("p", {
				cls: "setting-item-description journal-settings-note",
				text: definition.describe?.() ?? definition.desc,
			});
			return;
		}

		const setting = new Setting(this.containerEl).setName(definition.name).setDesc(definition.desc);
		const control = definition.control;
		switch (control.type) {
			case "inherited":
				this.renderInherited(setting, control);
				break;
			case "text":
				setting.addText((text) =>
					text
						.setPlaceholder(control.placeholder)
						.setValue(this.plugin.settings[control.key])
						.onChange((value) => this.setControlValue(control.key, value)),
				);
				break;
			case "toggle":
				setting.addToggle((toggle) => {
					if (control.key === "hideEmptyDays") this.hideEmptyToggle = toggle;
					toggle
						.setValue(this.plugin.settings[control.key])
						.onChange((value) => this.setControlValue(control.key, value));
				});
				break;
			case "slider":
				setting.addSlider((slider) => {
					slider
						.setLimits(control.min, control.max, control.step)
						.setValue(this.plugin.settings[control.key])
						.onChange((value) => this.setControlValue(control.key, value));
					if (!requireApiVersion("1.13.0")) showLegacySliderTooltip(slider);
				});
				break;
			case "dropdown":
				setting.addDropdown((dropdown) =>
					dropdown
						.addOptions(control.options)
						.setValue(this.plugin.settings[control.key])
						.onChange((value) => this.setControlValue(control.key, value)),
				);
				break;
		}
	}

	syncFilterControls(): void {
		this.hideEmptyToggle?.setValue(this.plugin.settings.hideEmptyDays);
	}
}

function isInheritedSetting(item: JournalSetting): item is JournalInheritedSetting {
	return item.control?.type === "inherited";
}

function isSettingKey(key: string): key is keyof JournalViewSettings {
	return key in DEFAULT_SETTINGS;
}

export function clampSaveDelay(value: number): number {
	return Math.max(MIN_SAVE_DELAY, Math.min(MAX_SAVE_DELAY, value));
}

export function clampReflectionContext(value: number): number {
	const clamped = Math.max(MIN_REFLECTION_CONTEXT, Math.min(MAX_REFLECTION_CONTEXT, value));
	return Math.round(clamped / REFLECTION_CONTEXT_STEP) * REFLECTION_CONTEXT_STEP;
}

/** A server address without trailing slashes, the default when left empty. */
export function reflectionServerSetting(value: string): string {
	return value.trim().replace(/\/+$/, "") || DEFAULT_REFLECTION_SERVER;
}

/** A folder path as the vault writes it, which its files' paths start with; `Reflections` when left empty. */
export function reflectionFolderSetting(value: string): string {
	const folder = normalizePath(value.trim());
	// An empty path normalizes to the vault's root, where reflections would mix with every other note.
	return folder && folder !== "/" ? folder : DEFAULT_SETTINGS.reflectionFolder;
}

export function clampLoadedDays(value: number): number {
	const clamped = Math.max(MIN_LOADED_DAYS, Math.min(MAX_LOADED_DAYS, value));
	return Math.round(clamped / LOADED_DAYS_STEP) * LOADED_DAYS_STEP;
}

function showLegacySliderTooltip(slider: unknown): void {
	(slider as LegacySliderTooltip).setDynamicTooltip();
}

/** Shows a slider's value while it is dragged; Obsidian 1.13 does that itself. */
export function showSliderTooltip(slider: unknown): void {
	if (!requireApiVersion("1.13.0")) showLegacySliderTooltip(slider);
}
