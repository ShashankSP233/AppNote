# Regenerating the printable PDFs

After editing any `NN-*.md` file in `docs/handover/`, run this from the top folder of the repository:

```powershell
$env:MARKDOWN_IT_PATH = "D:/Projects/reqflow/node_modules/.pnpm/markdown-it@14.3.0/node_modules/markdown-it"
node docs/handover/_tools/build-pdfs.mjs
```

It renders each document with `markdown-it` and `print.css`, then prints it with headless Chrome (or Edge). It writes:

- one PDF per document, `docs/handover/print/NN-*.pdf`,
- one merged PDF, `docs/handover/print/AppNote-Handover-Pack-COMPLETE.pdf`, with documents 00–10 in order. Each document starts on a new page, with the same styling as the single PDFs.

Settings:

- `MARKDOWN_IT_PATH`: AppNote is a Node project, but `markdown-it` is not one of its dependencies, and nothing should be installed into the repository for this. Point this at an existing `markdown-it` folder outside the repo, such as the one in ReqFlow above. If that is gone, install it once globally with `npm i -g markdown-it` and use `%APPDATA%\npm\node_modules\markdown-it`.
- `CHROME_PATH`: set this if Chrome/Edge is installed somewhere unusual.
- `HANDOVER_TITLE`: overrides the project name printed in each document's header (default "AppNote Handover Pack").
- `HANDOVER_FILE`: overrides the merged file's name (default: the project name with spaces as dashes, plus `-COMPLETE.pdf`).

To reuse this pack for another project, copy the whole `docs/handover/` folder into it. Keep the 00–10 file structure, replace the content, and change the `project` name in `build-pdfs.mjs`. `HANDOVER-PROMPT.md` is the reusable request that produces such a pack.
