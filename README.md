# Journal View

Give your daily notes a sense of continuity. Journal View brings them together in one scrollable,
editable timeline, so revisiting the past and writing today feel like part of the same story.

<p align="center">
  <img src="assets/journal-view.png" alt="Journal View open in Obsidian">
</p>

Open Journal View from the sidebar or run **Open journal** from the command palette.

- **Use the daily notes you already have.** Journal View works with your existing notes and daily-note
  settings—no plugin-specific formats, duplicate files, or lock-in.
- **Navigate and edit in one place.** Scroll through your journal, jump to any date, or return to
  today in one click, and read and write without switching between files, views, or editing modes.
- **Rediscover past entries.** Search across your journal to find notes, ideas, and memories from any
  day, revisit a random past day, and see how much you have written over the years in statistics.
- **Focus the timeline.** Filter daily notes by tags or property values, with include and exclude
  rules.
- **See what else each day held.** Optionally list the files you created or edited on each day,
  alongside that day's note.
- **Reflect on what you wrote.** Optionally, on desktop, ask a model on your own computer
  (through Ollama) about your journal: the last weeks, this date in past years, a person, a subject.
  It searches and reads the notes the question is about, and writes back what it finds, citing the
  days it draws on. Pick a preset or ask a question of your own, then ask follow-ups or regenerate
  it. Each reflection is saved as a note of its own. It is off until you turn it on; `gemma4:26b` or a
  bigger model is recommended, with at least 32 GB of unified or video memory.
- **Stay responsive across years of notes.** Journal View keeps the days around you ready to edit
  while efficiently handling the rest of your timeline.

## Learn more

The [guide](https://github.com/RUverse/journal-view/blob/main/docs/guide.md) covers each part of Journal View in detail:

- [Navigation](https://github.com/RUverse/journal-view/blob/main/docs/guide.md#navigation): going to a date, a random entry, and the date commands
- [Settings](https://github.com/RUverse/journal-view/blob/main/docs/guide.md#settings): every option and its default
- [Several notes a day](https://github.com/RUverse/journal-view/blob/main/docs/guide.md#several-notes-a-day): notes with text or a time after the date
- [File modification history](https://github.com/RUverse/journal-view/blob/main/docs/guide.md#file-modification-history): the files listed under each day
- [Filters](https://github.com/RUverse/journal-view/blob/main/docs/guide.md#filters): tag and property rules
- [Reflections](https://github.com/RUverse/journal-view/blob/main/docs/guide.md#reflections): asking a local model about your journal, and the notes it saves
- [Statistics](https://github.com/RUverse/journal-view/blob/main/docs/guide.md#statistics): the year mosaic and new words

## Privacy

Journal View works locally with files in your Obsidian vault. It does not collect telemetry, require
an account, or access files outside your vault.

Its only network requests are for reflections, which are off until you turn on **Reflections** in
Settings → Journal View. They go to the Ollama server set in the Reflect window's settings, which by
default runs on your own computer, and to nothing else. Opening the window asks that server which
models it has; a reflection, which you start yourself, sends it the notes it reads. If you turn on
search by meaning there, your notes are also sent to that server's embedding model, and an index made
from them is kept in the plugin's folder until you turn it off. Selecting **Install** in the window
has Ollama itself download that model.

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](https://github.com/RUverse/journal-view/blob/main/CONTRIBUTING.md) for how
to report a problem, set up the project and open a pull request.

## License

[MIT](LICENSE) © 2026 RUverse
