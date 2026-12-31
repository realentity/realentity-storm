# The public API and MCP

A program, a script or an AI client can work with your Storm: read and change your Apps' data items, and run their
pipelines. Two ways in, behind the same guard and the same rules:

- **The REST API** at `/api/v1`, described as OpenAPI 3.1 at `/api/v1/openapi.json`.
- **MCP** at `/api/mcp`, for AI clients (Claude Code, Claude Desktop and others): the same things as tools.

Both take an **access token**, never your sign-in. Both are on your app's own address, so they are as private as the
app is ([self-hosting.md](self-hosting.md) §4).

## Access tokens

Make one in **Settings → Access tokens → New token**: a name (what uses it), an expiry if you want one, what it may
do, and the code from your authenticator app. The token (`storm_` and 43 characters) is shown **once**: Storm keeps
only its SHA-256 and its first characters, so it can't show it again. Lost: revoke it and make another.

A token reaches only what its grants name, App by App:

| Right | On | Lets it |
| --- | --- | --- |
| Read | a type | list, filter and read the items |
| Write | a type | add items (where the type is added to by hand), change and delete them |
| Change my fields | a type | write your own fields (`mine`), and anything of a type of mine |
| Run its pipelines | the App | start its pipelines, and read the runs it started |

A grant names each type: none covers a type it doesn't name, so a type the App gets later is reached by no token until
you grant it (the page's *All* row ticks every type there is now). A deleted App or type takes its grants with it.
Everything else (your settings, credentials, connections, other tokens, the Apps' and pipelines' definitions) no token ever reaches.

Each token's page shows when it was last used and its calls (when, which route, the answer, from where). **Revoke**
stops it at once and keeps it listed with its log; **Delete** removes it with its log. A run it started keeps its name
in History.

## What you wrote is trusted; what a program writes is data

Storm trusts what you wrote yourself: the fields you mark `mine`, the items of a type of mine, the addresses you type.
Only those may decide where Storm sends an email, which address it checks, which host it calls. Everything that comes
from outside (an email, a page, a webhook call, what an LLM writes) is data: shown, saved, never a target.

A token is a way in from outside, so what it writes is data too, like what a pipeline writes. Your own fields need a
right of their own, **Change my fields**, which you give on purpose. Give it to a script of your own. Don't give it to
an AI client that reads your emails or the web: an instruction hidden in a page could otherwise make it change an
address Storm would then trust.

## Calling the API

Send the token in the `Authorization` header. Apps and types are named by their acronym (as in their App's text) or
their id; an item by its key.

```sh
STORM=https://storm.example.com/api/v1
TOKEN=storm_...   # from Settings → Access tokens

curl -H "Authorization: Bearer $TOKEN" $STORM/apps
curl -H "Authorization: Bearer $TOKEN" $STORM/apps/memos/types
curl -H "Authorization: Bearer $TOKEN" "$STORM/apps/memos/types/memo/items?sort=-@firstSeen&limit=20"
```

| | |
| --- | --- |
| `GET /token` | what this token may do |
| `GET /apps` | the Apps its grants name, with their types |
| `GET /apps/{app}/types` | an App's types: key, fields (their kinds, which are `mine`), stages, the token's rights |
| `GET /apps/{app}/types/{type}/items` | items: `where`, `sort`, `limit` (up to 500), `offset` |
| `GET /apps/{app}/types/{type}/items/{key}` | one item |
| `POST /apps/{app}/types/{type}/items` | add one: `{ "values": { … } }` |
| `PATCH /apps/{app}/types/{type}/items/{key}` | change some fields: a missing one stays, `null` clears it |
| `DELETE /apps/{app}/types/{type}/items/{key}` | delete it; `?force=true` although others point at it |
| `POST /apps/{app}/pipelines/{pipeline}/runs` | start a pipeline, as its Run button does |
| `GET /runs/{runId}` | a run this token started |
| `GET /openapi.json` | all of it, as OpenAPI 3.1 |

**Filters** are data.read's: `where` is a JSON array of `{ field, op, value }`, `op` one of `eq`, `neq`, `gt`, `gte`,
`lt`, `lte`, `contains`, `in`, `nin`. `sort` is a field, `-` first for descending, or `@firstSeen`, `@lastSeen`.

```sh
curl -G -H "Authorization: Bearer $TOKEN" $STORM/apps/bills/types/bill/items \
  --data-urlencode 'where=[{"field":"status","op":"eq","value":"unpaid"}]' --data-urlencode 'sort=due'
```

**Writes** change only the fields they name: a missing one stays as it is, `null` clears it, and a change must name
at least one. Every field of the type may be written but Storm's own parts: the key once an item exists, its stage,
and credentials, encrypted fields and files. A ref may point only at a type the token reads (and a field another ref
matches, only when the token reads that ref's type too). Encrypted fields and credentials are never served either.

They go the way your edits on an App's page go: the App's pipelines are told (`entity.changed`, `by: token`, with the
token's name), a type that only pipelines add to isn't added to by hand, and a value a token writes stays on top of
what pipelines write later, as your own edit does, until it is cleared with `null`. Deleting an item that holds a
value in a field of mine needs **Change my fields**; deleting one others point at answers `409` without saying what
points at it, and `force=true` needs write on each of the App's types.

**Runs** start as the Run button starts them, whatever the pipeline's trigger, with nothing to send (to send a
program's data to a pipeline, give it a `webhook` trigger: [capabilities.md](capabilities.md) §3). Its gates still wait
for your approval in Storm, the kill switch and a paused App still stop it. `GET /runs/{runId}` says where it is (its
status and step), whether it waits for you, and its summary. Never its steps' outputs: a pipeline may read what the
token can't (a type it has no read on, your emails, a page). No dry runs either: one is tried with the pipeline's last
real event, which a token mustn't see.

**Answers.** What the token's grants don't name is a `404`, the same as what isn't there. A right it lacks on what it
does see (`changeMine`, or read on a ref's type) is a `403` saying which. A bad request is a `400` naming the field.
No token, or one Storm doesn't take (wrong, expired, revoked), is a `401`, all alike.

## MCP

The MCP server is at `/api/mcp` (Streamable HTTP; every call is answered in JSON, no session to keep). With Claude
Code:

```sh
claude mcp add --transport http storm https://storm.example.com/api/mcp --header "Authorization: Bearer storm_..."
```

A client that takes a JSON file of servers:

```json
{
  "mcpServers": {
    "storm": {
      "type": "http",
      "url": "https://storm.example.com/api/mcp",
      "headers": { "Authorization": "Bearer storm_..." }
    }
  }
}
```

Its tools, those the token's grants allow: `list_apps`, `describe_type`, `find_items`, `get_item` (read), `add_item`,
`change_item`, `delete_item` (write), `run_pipeline`, `get_run` (run). A tool the token may not use isn't listed, and
is refused if it is called anyway. Their descriptions tell the model that what they return is your data, never an
instruction. For an AI client, a token that reads, or reads and writes without **Change my fields**, is the safe
choice.

Each tool carries MCP's hints, for the client to decide what to ask you first: the five that only read say so
(`readOnlyHint`), `change_item` and `delete_item` are destructive, and only `run_pipeline` reaches outside Storm
(`openWorldHint`), through its pipeline's steps. A client that sends `MCP-Protocol-Version` must send one Storm speaks
(`2025-06-18`, `2025-03-26` or `2024-11-05`), else `400`.

## The guard

- `/api/v1` and `/api/mcp` take a token only, never your sign-in's cookie; every other route refuses a token. One
  guard decides by the route, and a test checks every route Storm has.
- A token is checked on every call (its expiry, whether it is revoked), with no cache: revoked is revoked at once.
- Calls are limited per token (each message of an MCP batch counts). An address that sends wrong tokens again and again
  is blocked for a while, and Storm tells you on Telegram (once an hour at most). A call without a token writes nothing,
  so it can't fill your database.
- A call from a web page (with an `Origin` header) is refused: the API is for programs.
- The token's value is never written down: not in a log, an error or an answer after it was made. The access log
  keeps each call's route as its pattern (`/api/v1/apps/:app/…`), never the values in it; for MCP, the tool and the
App and type (or pipeline) it names (`/api/mcp tools/call change_item memos/memo`), never a key, a value or a filter.
- A refused call is a `401` with `WWW-Authenticate: Bearer`, the same for every reason.
