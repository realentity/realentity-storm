import { blankSecrets, excerptOf, isReadFailureKind, READ_FAILURE_KINDS, READ_FAILURE_TITLES, statusKind } from "./read-failure";

// M75-T3: a failed read's kinds, and never a secret in what is kept or shown
describe("read failures (M75-T3)", () => {
  it("has a title for each kind", () => {
    expect(READ_FAILURE_KINDS.every((k) => READ_FAILURE_TITLES[k].length > 0)).toBe(true);
    expect(isReadFailureKind("auth")).toBe(true);
    expect(isReadFailureKind("toString")).toBe(false);
    expect(isReadFailureKind(null)).toBe(false);
  });

  it("blanks a URL's password", () => {
    expect(blankSecrets('connect to "postgres://storm:s3cr3t-Pw@db.example.com:5432/app" failed')).toBe(
      'connect to "postgres://storm:•••@db.example.com:5432/app" failed',
    );
    expect(blankSecrets("https://user:p%40ss@api.example.com/x")).toBe("https://user:•••@api.example.com/x");
    // A user without a password, and a port, stay.
    expect(blankSecrets("postgres://storm@db.example.com:5432/app")).toBe("postgres://storm@db.example.com:5432/app");
    expect(blankSecrets("https://api.example.com:8443/v1")).toBe("https://api.example.com:8443/v1");
  });

  it("blanks a secret's query parameter, by its name", () => {
    expect(blankSecrets("GET https://api.example.com/v1?city=Sofia&apikey=abc123&units=metric")).toBe(
      "GET https://api.example.com/v1?city=Sofia&apikey=•••&units=metric",
    );
    expect(blankSecrets("https://x.example/?access_token=ya29.a0Af&page=2")).toBe("https://x.example/?access_token=•••&page=2");
    expect(blankSecrets("https://x.example/?api_key=1&sig=ZZ9&token=t0k#top")).toBe("https://x.example/?api_key=•••&sig=•••&token=•••#top");
    expect(blankSecrets("https://x.example/?Password=hunter22")).toBe("https://x.example/?Password=•••");
    // Not a secret's name.
    expect(blankSecrets("https://x.example/?keyword=tea&monkey=1")).toBe("https://x.example/?keyword=tea&monkey=•••");
    expect(blankSecrets("https://x.example/?page=2&q=key")).toBe("https://x.example/?page=2&q=key");
  });

  it("blanks an Authorization header and a bearer token", () => {
    expect(blankSecrets("Authorization: Bearer eyJhbGciOi.J9.x")).toBe("Authorization: Bearer •••");
    expect(blankSecrets('{"authorization":"Basic dXNlcjpwYXNz","accept":"json"}')).toBe('{"authorization":"Basic •••","accept":"json"}');
    expect(blankSecrets("authorization=sk_live_123, next")).toBe("authorization=•••, next");
    expect(blankSecrets("Proxy-Authorization: Digest abc")).toBe("Proxy-Authorization: Digest •••");
    expect(blankSecrets("the token was bearer abcdef123456 and more")).toBe("the token was bearer ••• and more");
    // Short words after "bearer" aren't tokens.
    expect(blankSecrets("a bearer bond")).toBe("a bearer bond");
  });

  it("blanks a connection string's password", () => {
    expect(blankSecrets("host=db.example.com user=storm password=s3cret dbname=app")).toBe("host=db.example.com user=storm password=••• dbname=app");
    expect(blankSecrets("Server=db;Password='a b c';Database=x")).toBe("Server=db;Password=•••;Database=x");
    expect(blankSecrets('password authentication failed for user "storm"')).toBe('password authentication failed for user "storm"');
  });

  it("leaves a message without secrets as it is", () => {
    const plain = 'api.example.com answered 404: {"error":"not found"}';
    expect(blankSecrets(plain)).toBe(plain);
  });

  it("excerpts an answer as one short line, its secrets blanked", () => {
    expect(excerptOf('{\n  "error": "bad",\n\t"token=abc12345"\n}')).toBe('{ "error": "bad", "token=abc12345" }');
    expect(excerptOf("x".repeat(250))).toBe(`${"x".repeat(200)}…`);
    expect(excerptOf("abcdef", 3)).toBe("abc…");
    expect(excerptOf("Authorization: Bearer abcdef123")).toBe("Authorization: Bearer •••");
    expect(excerptOf("  \n ")).toBe("");
    expect([401, 403, 404, 500].map(statusKind)).toEqual(["auth", "auth", "answer", "answer"]);
  });
});
