const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  os = require("node:os"),
  path = require("node:path");
const {
  summarizeVideo,
  detectParts,
  analyzeSceneWithAI,
  enhanceTextureWithNanoBanana,
} = require("../dist/gemini.js");
test("Gemini notes keep the key in the connector, send videos in commit order and reject bad responses", async () => {
  const old = process.env.GEMINI_API_KEY;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pieces-note-"));
  try {
    delete process.env.GEMINI_API_KEY;
    let calls = 0;
    const never = () => {
      calls++;
      throw Error("Unexpected network request");
    };
    await assert.rejects(summarizeVideo("unused", never), /Gemini API key/);
    assert.equal(calls, 0);
    process.env.GEMINI_API_KEY = "test-only";
    const first = path.join(dir, "one.mp4"),
      second = path.join(dir, "two.mp4");
    await fs.writeFile(first, "first");
    await fs.writeFile(second, "second");
    const note = await summarizeVideo(
      second,
      async (url, options) => {
        assert.equal(
          new URL(url).hostname,
          "generativelanguage.googleapis.com",
        );
        assert.equal(options.redirect, "error");
        assert.equal(options.headers["x-goog-api-key"], "test-only");
        assert.ok(!options.body.includes("test-only"));
        const parts = JSON.parse(options.body).input;
        assert.deepEqual(
          parts
            .slice(0, 2)
            .map((v) => Buffer.from(v.data, "base64").toString()),
          ["first", "second"],
        );
        return Response.json({
          steps: [
            {
              type: "user_input",
              content: [{ type: "text", text: "Ignored input." }],
            },
            {
              type: "model_output",
              content: [{ type: "text", text: "A box moved." }],
            },
          ],
        });
      },
      first,
    );
    assert.equal(note, "A box moved.");
    const localKeyNote = await summarizeVideo(
      first,
      async (_url, options) => {
        assert.equal(options.headers["x-goog-api-key"], "entered-in-app");
        return Response.json({
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: "Tabletop capture." }],
            },
          ],
        });
      },
      undefined,
      "entered-in-app",
    );
    assert.equal(localKeyNote, "Tabletop capture.");
    await assert.rejects(
      summarizeVideo(
        first,
        async () => new Response("sensitive detail", { status: 429 }),
      ),
      /HTTP 429/,
    );
    await assert.rejects(
      summarizeVideo(first, async () => Response.json({ outputs: [] })),
      /no usable capture note/,
    );
    const img = path.join(dir, "top.png");
    await fs.writeFile(img, "pngbytes");
    const parts = await detectParts(
      img,
      undefined,
      async (_url, options) => {
        assert.equal(options.headers["x-goog-api-key"], "entered-in-app");
        return Response.json({
          steps: [
            {
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: '```json\n[{"label":"Silver laptop","box_2d":[100,200,450,600]}]\n```',
                },
              ],
            },
          ],
        });
      },
      "entered-in-app",
    );
    assert.deepEqual(parts, [
      { label: "Silver laptop", box_2d: [100, 200, 450, 600] },
    ]);
    const analysis = await analyzeSceneWithAI(
      img,
      undefined,
      async () => {
        return Response.json({
          steps: [
            {
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: '{"surface":{"type":"tabletop","color_rgb":[230,230,228],"roughness":0.85,"fill_holes":true},"objects":[{"label":"Silver laptop","category":"laptop","box_2d":[100,200,450,600],"roughness":0.42,"metalness":0.32,"smooth_level":"high"}]}',
                },
              ],
            },
          ],
        });
      },
      "entered-in-app",
    );
    assert.deepEqual(analysis.surface, {
      type: "tabletop",
      color_rgb: [230, 230, 228],
      roughness: 0.85,
      fill_holes: true,
    });
    assert.equal(analysis.objects[0].metalness, 0.32);
    const fakePng = Buffer.alloc(80, 7).toString("base64");
    const nano = await enhanceTextureWithNanoBanana(
      img,
      undefined,
      async (url, options) => {
        assert.ok(url.includes("gemini-2.5-flash-image:generateContent"));
        assert.equal(options.headers["x-goog-api-key"], "entered-in-app");
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  { inlineData: { mimeType: "image/png", data: fakePng } },
                ],
              },
            },
          ],
        });
      },
      "entered-in-app",
    );
    assert.equal(nano.mimeType, "image/png");
    assert.equal(nano.data.length, 80);
    await fs.unlink(img).catch(() => {});
  } finally {
    if (old === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = old;
    await fs.unlink(path.join(dir, "one.mp4")).catch(() => {});
    await fs.unlink(path.join(dir, "two.mp4")).catch(() => {});
    await fs.rmdir(dir);
  }
});
