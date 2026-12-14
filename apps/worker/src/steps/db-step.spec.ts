import { databaseOf } from "./db-step";

// M75-T4: a database as the outside requests' log names it
describe("databaseOf (M75-T4)", () => {
  it("names the server and the database, never who or a password", () => {
    expect(databaseOf("postgresql://reader:s3cret@DB.example.com:6543/app?sslmode=require")).toBe("postgres://db.example.com:6543/app");
    expect(databaseOf("postgres://reader:s3cret@db.example.com/app")).toBe("postgres://db.example.com:5432/app");
    expect(databaseOf("postgres://db.example.com")).toBe("postgres://db.example.com:5432");
    expect(databaseOf("postgres://db.example.com/")).toBe("postgres://db.example.com:5432");
    expect(databaseOf("not a url")).toBe("postgres://unknown");
  });
});
