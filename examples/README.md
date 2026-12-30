# Offices for Agent Quarter

An office is any program that shows your company. The backend tells it
who is there and who is busy, and the office draws it in its own way.

- [`tiny-office/`](tiny-office/index.html): one HTML file, one block for
  each employee. Click a block to give that employee work.

Try it:

1. Start Agent Quarter and open its management page. Under
   **Organization → Offices of your own**, make a key.
2. Open `tiny-office/index.html` in a browser (a double-click is enough).
3. Type the address and the key.

## Make your own

Give [`protocol/SPEC.md`](../protocol/SPEC.md) to your AI and say what your
office should look like: "Read this file and build me an office that looks
like a harbour." The file is all it needs, for a web page as well as for a
native app. Your running copy of Agent Quarter also has it, at
`http://127.0.0.1:4600/office/v1/spec`.
