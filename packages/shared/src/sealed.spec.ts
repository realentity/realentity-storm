import { credentialAt, isCredentialHandle, sealedAt } from "./sealed";

// M74-T5b3: a sealed value's place, its AAD: its type's id, its data item's key and its field's id.
describe("where a sealed value belongs", () => {
  const place = { typeId: "4f6c2a1e-6c1b-4e0a-9a51-2f3c5d7e8a90", key: "API token/1", fieldId: "9b2d7e4c-1a3f-4c5e-8d6b-0e7f1a2b3c4d" };

  it("is its type's id, its data item's key (encoded) and its field's id", () => {
    expect(sealedAt(place)).toBe("4f6c2a1e-6c1b-4e0a-9a51-2f3c5d7e8a90/API%20token%2F1/9b2d7e4c-1a3f-4c5e-8d6b-0e7f1a2b3c4d");
  });

  it("is another place for another type, data item or field", () => {
    const others = [{ ...place, typeId: "00000000-0000-4000-8000-000000000001" }, { ...place, key: "API token/2" }, { ...place, fieldId: "00000000-0000-4000-8000-000000000002" }];
    for (const other of others) expect(sealedAt(other)).not.toBe(sealedAt(place));
  });

  it("a credential's handle has a place of its own, told apart from a value's", () => {
    expect(credentialAt(place)).toBe(`cred:${sealedAt(place)}`);
    const at = (value: string) => ({ $sealed: { at: value, ciphertext: "", iv: "", authTag: "", wrappedDek: "", keyVersion: 1, hash: "", hashKeyVersion: 1 } });
    expect([isCredentialHandle(at(credentialAt(place))), isCredentialHandle(at(sealedAt(place)))]).toEqual([true, false]);
  });
});
