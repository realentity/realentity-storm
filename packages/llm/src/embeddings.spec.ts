import { EMBEDDING_DIMENSIONS, embeddingsFrom, OpenAiEmbeddings } from "./embeddings";

const KEY = "test-key-not-real";
const vector = (n: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, () => n);

/** A fake embeddings server: answers in order, records each request. */
function fakeServer(...answers: (Response | Error)[]) {
  const requests: { url: string; init: RequestInit; body: { model: string; input: string[]; dimensions: number } }[] = [];
  const send = jest.fn((url: string, init?: RequestInit) => {
    requests.push({ url, init: init ?? {}, body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { model: string; input: string[]; dimensions: number } });
    const answer = answers.shift();
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer ?? new Response("{}"));
  });
  return { send: send as unknown as typeof fetch, requests };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

// M73-T2: the embeddings the learning and the topics use (docs/design.md §8)
describe("OpenAiEmbeddings", () => {
  it("embeds the texts in order, cut to their start, at 1024 dimensions, counting the tokens", async () => {
    const server = fakeServer(json({ data: [{ index: 1, embedding: vector(2) }, { index: 0, embedding: vector(1) }], usage: { prompt_tokens: 42 } }));
    const embeddings = new OpenAiEmbeddings(KEY, "bge-m3", server.send, "http://ollama.test/v1");
    const { vectors, usage } = await embeddings.embed(["short", "x".repeat(20_000)]);

    expect(vectors.map((v) => v[0])).toEqual([1, 2]);
    expect(usage).toMatchObject({ models: ["bge-m3"], calls: 1, inputTokens: 42, outputTokens: 0 });
    const [request] = server.requests;
    expect(request.url).toBe("http://ollama.test/v1/embeddings");
    expect(request.init.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    expect(request.body).toMatchObject({ model: "bge-m3", dimensions: EMBEDDING_DIMENSIONS });
    expect(request.body.input.map((t) => t.length)).toEqual([5, 12_000]);
  });

  it("asks nothing for no texts; sends no key when there is none; counts no tokens when the server says none", async () => {
    const server = fakeServer(json({ data: [{ index: 0, embedding: vector(1) }] }));
    const embeddings = new OpenAiEmbeddings(undefined, "bge-m3", server.send, "http://ollama.test/v1");
    expect(await embeddings.embed([])).toEqual({ vectors: [], usage: expect.objectContaining({ calls: 0 }) as unknown });
    expect(server.requests).toHaveLength(0);
    expect((await embeddings.embed(["a"])).usage.inputTokens).toBe(0);
    expect(server.requests[0].init.headers).not.toHaveProperty("authorization");
  });

  it("refuses what can't be stored: unreachable, refused, too few vectors, or vectors of another size", async () => {
    const server = fakeServer(
      new TypeError("fetch failed"),
      json({ error: { message: "model not found" } }, 404),
      new Response("<html>oops</html>", { status: 500 }),
      json({ data: [{ index: 0, embedding: vector(1) }] }),
      json({ data: [{ index: 0, embedding: [1, 2, 3] }, { index: 1, embedding: vector(1) }] }),
    );
    const embeddings = new OpenAiEmbeddings(KEY, "bge-m3", server.send, "http://ollama.test/v1");
    const messages: string[] = [];
    for (let i = 0; i < 5; i++) messages.push(((await embeddings.embed(["a", "b"]).catch((e: unknown) => e)) as Error).message);
    expect(messages).toEqual([
      "The embeddings server could not be reached",
      "The embeddings server refused the request (404: model not found)",
      "The embeddings server refused the request (500)",
      "The embeddings server returned 1 embedding(s) of the wrong shape (1024 dimensions needed)",
      "The embeddings server returned 2 embedding(s) of the wrong shape (1024 dimensions needed)",
    ]);
    expect(messages.join(" ")).not.toContain(KEY);
  });
});

describe("embeddingsFrom", () => {
  afterEach(() => jest.restoreAllMocks());

  it("none when nothing is chosen; the chosen server and model, its address without trailing slashes, for its owner", async () => {
    const lookup = jest.fn((owner?: string) => Promise.resolve(owner === "ana" ? { baseUrl: "http://ollama.test/v1//", model: "bge-m3" } : null));
    const source = embeddingsFrom(lookup);
    expect(await source.current("bob")).toBeNull();

    const fetched = jest.spyOn(globalThis, "fetch").mockResolvedValue(json({ data: [{ index: 0, embedding: vector(1) }] }));
    const embeddings = await source.current("ana");
    expect(embeddings?.model).toBe("bge-m3");
    await embeddings!.embed(["a"]);
    expect(fetched.mock.calls[0][0]).toBe("http://ollama.test/v1/embeddings");
    expect(lookup.mock.calls).toEqual([["bob"], ["ana"]]);
  });
});
