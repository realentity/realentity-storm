import { type AppSummaryView, type TelegramAppBotRequest, type TelegramAppBotView, type TelegramCommandView, type TelegramTestView } from "@realentity/storm-shared";
import { IconPencil, IconPlayerPlay, IconPlus, IconRobot, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { toast } from "react-toastify";
import { api } from "../lib/endpoints";
import { validCode } from "../lib/code";
import { useAction, useLoad } from "../lib/use-load";
import { CodeField } from "./CodeField";
import { ErrorAlert, Loading, Modal } from "./ui";

/**
 * M80: bots for Apps (Settings → Telegram, docs/telegram.md): a bot of some Apps' own, beside the Storm bot. Everything
 * of an App on one goes through it: its commands (a message or a file without one is the bot's default command) and its
 * pipelines' messages. Storm's own commands, the builder, approvals and alerts stay on the Storm bot, whose chat and
 * webhook secret an App bot uses. An App is on one bot at most.
 */
export function TelegramBotsCard({ hooksPublicUrl, onChanged }: { hooksPublicUrl: string | null; onChanged: () => void }) {
  const bots = useLoad(() => api.telegram.bots.list(), []);
  const storm = useLoad(() => api.telegram.connection.get(), []);
  const apps = useLoad(() => api.apps.list(), []);
  const commands = useLoad(() => api.telegram.commands(), []);
  const action = useAction();
  const [editing, setEditing] = useState<TelegramAppBotView | "new" | null>(null);
  const [removing, setRemoving] = useState<TelegramAppBotView | null>(null);
  const [tests, setTests] = useState<Record<string, TelegramTestView | "running">>({});
  const changed = () => {
    bots.reload();
    commands.reload();
    onChanged();
  };
  const toggle = async (bot: TelegramAppBotView, enabled: boolean) => {
    if (await action.run(() => api.telegram.bots.save(bot.botId, { enabled }))) {
      toast.success(`${bot.name} is ${enabled ? "on" : "off"}`);
      changed();
    }
  };
  const runTest = async (botId: string) => {
    setTests((t) => ({ ...t, [botId]: "running" }));
    const result = await api.telegram.bots.test(botId).catch((error: Error): TelegramTestView => ({ ok: false, bot: null, error: error.message }));
    setTests((t) => ({ ...t, [botId]: result }));
  };
  const ready = storm.data?.configured ?? false;
  /** The Storm bot's address + /<id>, else the hooks address + /telegram/<id>: what an App bot is registered at. */
  const addressOf = (botId: string) =>
    storm.data?.webhookUrl ? `${storm.data.webhookUrl}/${botId}` : hooksPublicUrl ? `${hooksPublicUrl}/telegram/${botId}` : null;

  return (
    <div className="card" data-testid="telegram-bots">
      <div className="card-header">
        <h3 className="card-title">
          <IconRobot size={18} className="me-2" />
          Bots for Apps
        </h3>
        <div className="card-actions">
          <button type="button" className="btn btn-sm" disabled={!ready} onClick={() => setEditing("new")} data-testid="telegram-bot-add">
            <IconPlus size={16} className="me-1" />
            Add a bot
          </button>
        </div>
      </div>
      <ErrorAlert error={action.error ?? bots.error ?? storm.error} />
      <div className="card-body small text-secondary border-bottom">
        Optional: a bot of its own for an App or two, so their chat stays apart. Everything of those Apps goes through it,
        and a message or a photo without a command is its default command. Storm's own commands, approvals and alerts stay on
        the Storm bot.{!ready && " Set up the Storm bot first: an App bot uses its chat and its webhook secret."}
      </div>
      {!bots.data ? (
        <Loading />
      ) : bots.data.length === 0 ? (
        <div className="card-body text-secondary" data-testid="telegram-bots-none">
          None: every App is on the Storm bot.
        </div>
      ) : (
        <div className="list-group list-group-flush">
          {bots.data.map((bot) => {
            const test = tests[bot.botId];
            return (
              <div key={bot.botId} className="list-group-item" data-testid="telegram-bot">
                <div className="d-flex align-items-center gap-3">
                  <label className="form-check form-switch m-0">
                    <input
                      type="checkbox"
                      className="form-check-input"
                      checked={bot.enabled}
                      disabled={action.busy}
                      onChange={(e) => void toggle(bot, e.target.checked)}
                      aria-label={`${bot.name} on`}
                    />
                  </label>
                  <div className="flex-fill small">
                    <div>
                      <strong>{bot.name}</strong> · token {bot.tokenHint ?? "set"}
                    </div>
                    <div data-testid="telegram-bot-apps">{bot.apps.length ? bot.apps.map((a) => a.name).join(", ") : "No App yet"}</div>
                    <div className="text-secondary" data-testid="telegram-bot-default">
                      {bot.defaultPipeline?.command ? `Without a command: /${bot.defaultPipeline.command}` : "No default command"}
                      {bot.webhookUrl ? ` · registered at ${bot.webhookUrl}` : " · webhook not registered from Storm"}
                    </div>
                  </div>
                  <button type="button" className="btn btn-sm" onClick={() => void runTest(bot.botId)} disabled={test === "running"} data-testid="telegram-bot-test">
                    <IconPlayerPlay size={16} className="me-1" />
                    Test
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditing(bot)} aria-label={`Change ${bot.name}`} data-testid="telegram-bot-edit">
                    <IconPencil size={16} />
                  </button>
                  <button type="button" className="btn btn-sm btn-ghost-danger" onClick={() => setRemoving(bot)} aria-label={`Remove ${bot.name}`}>
                    <IconTrash size={16} />
                  </button>
                </div>
                {test && test !== "running" && (
                  <div className={`small mt-2 ${test.ok ? "text-green" : "text-red"}`} data-testid="telegram-bot-test-result">
                    {test.ok ? `${test.bot ?? "The bot"} works: a test message went to your chat.` : `${test.bot ? `${test.bot}: ` : ""}${test.error}`}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {editing && (
        <BotForm
          bot={editing === "new" ? null : editing}
          bots={bots.data ?? []}
          apps={(apps.data ?? []).filter((a) => a.system === null)}
          commands={commands.data?.commands ?? []}
          address={editing === "new" ? addressOf("<its id>") : addressOf(editing.botId)}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            changed();
          }}
        />
      )}
      {removing && (
        <Modal
          title={`Remove ${removing.name}?`}
          onClose={() => setRemoving(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-testid="telegram-bot-remove"
                onClick={() =>
                  void action.run(() => api.telegram.bots.remove(removing.botId).then(() => true)).then((done) => {
                    setRemoving(null);
                    if (!done) return;
                    toast.success(`${removing.name} is removed`);
                    changed();
                  })
                }
              >
                Remove
              </button>
            </>
          }
        >
          Its token is deleted and Telegram stops sending its updates to Storm.
          {removing.apps.length > 0 && ` ${removing.apps.map((a) => a.name).join(", ")} go back to the Storm bot.`}
        </Modal>
      )}
    </div>
  );
}

/** Adding a bot, or changing one: its token, its Apps (those on no other bot), its default command, and registering. */
function BotForm({
  bot,
  bots,
  apps,
  commands,
  address,
  onClose,
  onSaved,
}: {
  bot: TelegramAppBotView | null;
  bots: TelegramAppBotView[];
  apps: AppSummaryView[];
  commands: TelegramCommandView[];
  /** Where it is registered unless another address is given; null: no address to register at. */
  address: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const action = useAction();
  const [botToken, setBotToken] = useState("");
  const [appIds, setAppIds] = useState<string[]>(bot?.apps.map((a) => a.appId) ?? []);
  const [defaultPipelineId, setDefault] = useState<string>(bot?.defaultPipeline?.pipelineId ?? "");
  const [register, setRegister] = useState(bot === null);
  const [secret, setSecret] = useState("");
  const [url, setUrl] = useState("");
  const [code, setCode] = useState("");
  const elsewhere = (appId: string) => bots.find((b) => b.botId !== bot?.botId && b.apps.some((a) => a.appId === appId));
  // The commands of the chosen Apps' pipelines: the default is one of them.
  const choices = commands.filter((c) => c.pipeline && appIds.includes(c.pipeline.appId));
  const chosenDefault = choices.some((c) => c.pipeline!.pipelineId === defaultPipelineId) ? defaultPipelineId : "";
  const body: TelegramAppBotRequest = {
    ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
    appIds,
    defaultPipelineId: chosenDefault || null,
    ...(register ? { register: { secret: secret.trim(), ...(url.trim() ? { url: url.trim() } : {}) } } : {}),
  };
  const needsCode = body.botToken !== undefined || body.register !== undefined;
  const ready = (bot !== null || botToken.trim() !== "") && (!register || secret.trim().length >= 32) && (!needsCode || validCode(code));
  const toggleApp = (appId: string, on: boolean) => setAppIds((ids) => (on ? [...ids, appId] : ids.filter((id) => id !== appId)));
  const save = async () => {
    const withCode = { ...body, ...(needsCode ? { code } : {}) };
    const saved = await action.run(() => (bot ? api.telegram.bots.save(bot.botId, withCode) : api.telegram.bots.add(withCode)));
    if (!saved) return;
    if (saved.registered && !saved.registered.ok) toast.warning(`Saved, but Telegram didn't take the webhook: ${saved.registered.error}`);
    else toast.success(saved.registered?.ok ? `${saved.name} is saved, and its webhook is registered with Telegram` : `${saved.name} is saved`);
    onSaved();
  };

  return (
    <Modal
      title={bot ? `Change ${bot.name}` : "Add a bot for Apps"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={action.busy || !ready} onClick={() => void save()} data-testid="telegram-bot-save">
            Save
          </button>
        </>
      }
    >
      <ErrorAlert error={action.error} />
      <label className="form-label w-100">
        Bot token, from @BotFather
        <input
          type="password"
          className="form-control"
          autoComplete="off"
          value={botToken}
          onChange={(e) => setBotToken(e.target.value)}
          placeholder={bot?.tokenHint ? `set (${bot.tokenHint}); type a new one to replace it` : "123456:ABC…: a bot of its own, not the Storm bot"}
          data-testid="telegram-bot-token"
        />
      </label>
      <div className="form-label">Its Apps</div>
      <div className="mb-3" data-testid="telegram-bot-app-choices">
        {apps.length === 0 && <div className="small text-secondary">No Apps yet.</div>}
        {apps.map((app) => {
          const other = elsewhere(app.appId);
          return (
            <label key={app.appId} className="form-check">
              <input
                type="checkbox"
                className="form-check-input"
                checked={appIds.includes(app.appId)}
                disabled={other !== undefined}
                onChange={(e) => toggleApp(app.appId, e.target.checked)}
                data-testid="telegram-bot-app"
                data-app={app.name}
              />
              <span className="form-check-label">
                {app.name}
                {other && <span className="text-secondary small"> · on {other.name}</span>}
              </span>
            </label>
          );
        })}
      </div>
      <label className="form-label w-100">
        Without a command
        <select className="form-select" value={chosenDefault} onChange={(e) => setDefault(e.target.value)} data-testid="telegram-bot-default-choice">
          <option value="">Nothing: a message without a command gets the bot's commands</option>
          {choices.map((c) => (
            <option key={c.pipeline!.pipelineId} value={c.pipeline!.pipelineId}>
              /{c.command}: {c.pipeline!.name}
              {c.answers ? "" : " (off)"}
            </option>
          ))}
        </select>
        <span className="form-hint">A message, or a photo or a file without a command as its caption, starts this command (its caption, or the text, as what follows it).</span>
      </label>
      <label className="form-check">
        <input type="checkbox" className="form-check-input" checked={register} onChange={(e) => setRegister(e.target.checked)} data-testid="telegram-bot-register" />
        <span className="form-check-label">Register its webhook with Telegram (setWebhook)</span>
      </label>
      {register && (
        <div className="mb-3">
          <input
            type="password"
            className="form-control mb-1"
            autoComplete="off"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder="the Storm bot's webhook secret"
            data-testid="telegram-bot-secret"
          />
          <input className="form-control" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={address ?? "https://hooks.example.com/hooks/telegram/<its id>"} data-testid="telegram-bot-url" />
          <div className="form-hint">
            All bots share the Storm bot's secret (Storm keeps only its hash, so paste it here). Each has its own address
            {address ? `: ${address} unless you give another.` : ": give one, or save the hooks address first."}
          </div>
        </div>
      )}
      {needsCode && <CodeField value={code} onChange={setCode} hint="Asked again for a token or registering: they decide where your Apps' messages come from." testId="telegram-bot-code" />}
    </Modal>
  );
}
