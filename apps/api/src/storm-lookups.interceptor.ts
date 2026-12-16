import { isNotFound, StormAcronymTakenError, StormRemadeError, StormSystemAppError } from "@realentity/storm-db";
import { StormLookupError } from "@realentity/storm-shared";
import { BadRequestException, type CallHandler, ConflictException, Injectable, type NestInterceptor, NotFoundException } from "@nestjs/common";
import { ListQueryRefused } from "./apps/type-list";
import { catchError, type Observable } from "rxjs";

/**
 * M74-T2b, one way in: a resource that a request names and that a resolver doesn't find (not there, or another
 * user's) is a 404; a title that more than one answers, a 409 naming their acronyms; an acronym a text asks for that
 * is taken, a 409 (M74-T2c1); a part a pipeline's version holds that was removed and made again since, a 409
 * (M74-T5c); a change Storm's own Apps refuse (deleted, renamed, edited), a 409 (M77); a list's query it can't answer,
 * a 400 (M68-T1: the list logic knows nothing of HTTP). Elsewhere it would be a 500.
 */
@Injectable()
export class StormLookupsInterceptor implements NestInterceptor {
  intercept(_context: unknown, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((error: unknown) => {
        if (isNotFound(error)) throw new NotFoundException((error as Error).message);
        if (error instanceof StormLookupError) throw new ConflictException(error.message);
        if (error instanceof StormAcronymTakenError) throw new ConflictException(error.message);
        if (error instanceof StormRemadeError) throw new ConflictException(error.message);
        if (error instanceof StormSystemAppError) throw new ConflictException(error.message);
        if (error instanceof ListQueryRefused) throw new BadRequestException(error.message);
        throw error;
      }),
    );
  }
}
