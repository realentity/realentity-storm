import { outsideSystemKind } from "./outside-systems-api";

// M75-T4: what an outside system is, by how it is reached
describe("outside systems (M75-T4)", () => {
  it("reads a system's kind from its connection", () => {
    expect(outsideSystemKind("https://api.example.com")).toBe("api");
    expect(outsideSystemKind("http://localhost:8080")).toBe("api");
    expect(outsideSystemKind("postgres://db.example.com:5432/app")).toBe("database");
    expect(outsideSystemKind("postgresql://db.example.com:5432/app")).toBe("database");
    expect(outsideSystemKind("imap://mail.example.com:993")).toBe("mail");
    expect(outsideSystemKind("smtp://mail.example.com:465")).toBe("mail");
    expect(outsideSystemKind("https://api.telegram.org")).toBe("telegram");
    expect(outsideSystemKind("https://www.googleapis.com")).toBe("google");
    expect(outsideSystemKind("https://calendar.googleapis.com")).toBe("google");
    // Not Google's or Telegram's own, though it looks like it.
    expect(outsideSystemKind("https://api.telegram.org.example.com")).toBe("api");
    expect(outsideSystemKind("https://googleapis.com.example.com")).toBe("api");
    expect(outsideSystemKind("http://www.googleapis.com")).toBe("api");
  });
});
