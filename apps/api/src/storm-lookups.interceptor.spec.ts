import { StormNotFoundError } from "@realentity/storm-db";
import { StormLookupError } from "@realentity/storm-shared";
import { ConflictException, NotFoundException } from "@nestjs/common";
import { firstValueFrom, of, throwError } from "rxjs";
import { StormLookupsInterceptor } from "./storm-lookups.interceptor";

// M74-T2b: what a resolver doesn't find is a 404; a title several have, a 409; anything else passes as it is.
describe("StormLookupsInterceptor", () => {
  const interceptor = new StormLookupsInterceptor();
  const answer = (error: unknown) => firstValueFrom(interceptor.intercept(undefined, { handle: () => throwError(() => error) }));

  it("none: 404, with what wasn't found", async () => {
    await expect(answer(new StormLookupError({ kind: "app", acronym: "films", scope: { userId: "u" } }, "none"))).rejects.toThrow(
      new NotFoundException('No app "films"'),
    );
    await expect(answer(new StormNotFoundError("pipeline version v1"))).rejects.toBeInstanceOf(NotFoundException);
  });

  it("several: 409, naming their acronyms", async () => {
    const several = new StormLookupError({ kind: "pipeline", title: "Draft", scope: { userId: "u", appId: null } }, "several", [
      { id: "1", acronym: "draft", title: "Draft" },
      { id: "2", acronym: "draft_2", title: "Draft" },
    ]);
    const thrown = await answer(several).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ConflictException);
    expect((thrown as Error).message).toBe('More than one pipeline titled "Draft": "draft", "draft_2"');
  });

  it("anything else, and an answer, as they are", async () => {
    const other = new Error("boom");
    await expect(answer(other)).rejects.toBe(other);
    await expect(firstValueFrom(interceptor.intercept(undefined, { handle: () => of(42) }))).resolves.toBe(42);
  });
});
