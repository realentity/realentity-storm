import { report } from "../../test/support/delivery-report";
import { bounceOf } from "./bounce";

const bounceIn = (raw: string) => Promise.resolve(bounceOf(raw));

// M59-T7: a bounce read from the delivery report itself
describe("bounceOf (M59-T7)", () => {
  it("a permanent failure: the recipient the report names, its status", async () => {
    expect(await bounceIn(report("Final-Recipient: rfc822; Gone@Example.com\nOriginal-Recipient: rfc822;gone@example.com\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 User unknown"))).toEqual({
      recipient: "gone@example.com",
      status: "5.1.1",
      permanent: true,
    });
  });

  it("a delay, or a temporary failure: not permanent", async () => {
    expect(await bounceIn(report("Final-Recipient: rfc822; slow@example.com\nAction: delayed\nStatus: 4.4.7"))).toEqual({ recipient: "slow@example.com", status: "4.4.7", permanent: false });
    expect(await bounceIn(report("Final-Recipient: rfc822; full@example.com\nAction: failed\nStatus: 4.2.2"))).toEqual({ recipient: "full@example.com", status: "4.2.2", permanent: false });
    // Still being tried, though its status is 5.x.x (some servers say so of a long delay): not given up.
    expect(await bounceIn(report("Final-Recipient: rfc822; late@example.com\nAction: delayed\nStatus: 5.4.7"))).toEqual({ recipient: "late@example.com", status: "5.4.7", permanent: false });
  });

  it("of several recipients, the one that failed; the global kind too", async () => {
    const two = "Final-Recipient: rfc822; ok@example.com\nAction: delayed\nStatus: 4.4.1\n\nFinal-Recipient: rfc822; gone@example.com\nAction: failed\nStatus: 5.2.1";
    expect(await bounceIn(report(two))).toEqual({ recipient: "gone@example.com", status: "5.2.1", permanent: true });
    expect(await bounceIn(report("Final-Recipient: utf-8; gone@example.com\nAction: failed\nStatus: 5.1.1", "message/global-delivery-status"))).toMatchObject({ recipient: "gone@example.com", permanent: true });
    // Its lines ending in CRLF, as they come from a server; the report base64-encoded.
    expect(await bounceIn(report("Final-Recipient: rfc822; gone@example.com\nAction: failed\nStatus: 5.1.1").replace(/\n/g, "\r\n"))).toMatchObject({ recipient: "gone@example.com" });
    const encoded = Buffer.from("Reporting-MTA: dns; mx.example\n\nFinal-Recipient: rfc822; gone@example.com\nAction: failed\nStatus: 5.1.1\n").toString("base64");
    const base64 = report("X").replace("Content-Type: message/delivery-status\n\nReporting-MTA: dns; mx.example\nArrival-Date: Tue, 15 Dec 2026 10:00:00 +0000\n\nX\n", `Content-Type: message/delivery-status\nContent-Transfer-Encoding: base64\n\n${encoded}\n`);
    expect(await bounceIn(base64)).toMatchObject({ recipient: "gone@example.com", permanent: true });
  });

  it("none: an ordinary message, a report that names no recipient (the text around it isn't read)", async () => {
    expect(await bounceIn("From: ana@example.com\nTo: me@storm.test\nSubject: Hello\n\nFinal-Recipient: rfc822; x@example.com\nAction: failed\nStatus: 5.1.1\n")).toBeNull();
    expect(await bounceIn(report("Action: failed\nStatus: 5.1.1"))).toBeNull();
  });
});
