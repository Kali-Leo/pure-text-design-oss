# Pure Text Design

Sketch an app in words. Write one card per screen, connect the cards, and choose a visual style. Pure Text Design can turn the result into an interactive prototype you can click through and revise with notes.

You can write, connect, and revisit cards without an account or an API key. Generating screens uses Claude. A live backend is optional.

![Three connected cards for a reading journal in the editor](docs/reading-journal.png)

## Run locally

Use Node.js 24 or newer, npm, and a recent desktop browser. The editor runs directly from the source checkout.

```sh
git clone https://github.com/Kali-Leo/pure-text-design-oss.git
cd pure-text-design-oss
npm ci --prefix dev
npm start --prefix dev
```

Open [127.0.0.1:47833](http://127.0.0.1:47833/) and choose a device and language. Keep the terminal open while you work. The second server on port 47834 hosts local previews of published projects.

## Try a reading journal

Start with a small interaction. A reader chooses a book, reviews their notes, then saves a new passage.

| Card | What to type |
| --- | --- |
| Bookshelf | Show the books I am reading with the author and reading progress. Open a book to see its notes. |
| Reading notes | Show notes for the selected book, newest first. Include an Add note button. |
| Add note | Ask for a page number and a passage. Save the note and return to the list. |

1. Type the first description into the blank card. Press **Tab** at the end to create a connected card. Repeat for the third screen.
2. Try **Shift+Tab** to merge a card back into its parent. The history button in the upper left lets you revisit earlier versions.
3. Click the down arrow at the top center to browse 111 visual styles. You can preview the examples before choosing a model connection.
4. With Claude configured, generate the first preview, adjust the style, then confirm it for the remaining screens. Leave a note on an element to request a targeted change.

## Optional connections

- **Claude Code** — Install the `claude` CLI and sign in. The local server calls it from your PATH when you request generation.
- **Anthropic API** — Alternatively, open [the key prompt](http://127.0.0.1:47833/#apikey). This mode stores the key in browser local storage and sends requests directly to Anthropic. Reopen the prompt and submit an empty value to remove the key.
- **Neon** — Set `NEON_API_KEY` in the server environment before starting the app. Backend deployment also uses the `zip` command. Start with an isolated development project. With the backend enabled, generation can create cloud resources, apply database changes, and deploy server functions automatically.

Model calls and cloud services may incur charges. Generation sends relevant project content to the configured provider. Some style examples load fonts from Google Fonts.

## Where your work lives

The editor stores the current project in browser local storage and its history in IndexedDB. Use the same browser profile and address to return to it. Clearing site data removes that local copy.

The server stores connector credentials, usage records, backend metadata, and local sites under `~/.local/share/pure-text-design-oss/`. Keep that directory private. The editor is intended for a trusted local machine. Both servers bind to the loopback interface.

## Development

| Path | Purpose |
| --- | --- |
| [app/index.html](app/index.html) | Card editor, history, style picker, and prototype playback |
| [dev/claude-bridge.mjs](dev/claude-bridge.mjs) | Local HTTP service, model calls, integrations, and site previews |
| [dev/ai-core.mjs](dev/ai-core.mjs) | Prompt construction and response parsing |
| [dev/neon.mjs](dev/neon.mjs) | Database and server function deployment |
| [dev/feel](dev/feel) | Style examples and thumbnails |
| [dev/ui](dev/ui) | Tools for rebuilding the embedded component styles |

Run `npm run check --prefix dev` in a POSIX shell. If the server is running and both `google-chrome` and `curl` are on your PATH, the check also opens the editor in headless Chrome. To rebuild the embedded styles, run `npm ci --prefix dev/ui` followed by `node dev/ui/build.mjs`.

Issues and pull requests are welcome. For UI changes, include a short reproduction and the browser you used. Use sample data and remove credentials from screenshots and logs.

## License

[MIT](LICENSE) for project code. Bundled fonts, icons, components, and data retain their respective licenses in [dev/vendor](dev/vendor), [dev/vendor/fonts](dev/vendor/fonts), [dev/ui](dev/ui), and [dev/ui/shadcn](dev/ui/shadcn/LICENSE.md).
