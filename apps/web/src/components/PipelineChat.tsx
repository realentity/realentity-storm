import { type BuilderChatView } from "@realentity/storm-shared";
import { IconMessagePlus, IconMessageQuestion } from "@tabler/icons-react";
import { useState } from "react";
import { api } from "../lib/endpoints";
import { useLoad } from "../lib/use-load";
import { BuilderChat } from "./BuilderChat";

/**
 * The pipeline page's chat (docs/design.md §2.5): its latest chat, or a new one; older chats stay selectable. M72-T9: a
 * new chat is a change, or a question about its runs, which only reads; `ask`, a run's id, starts one about that run.
 */
export function PipelineChat({ pipelineId, onSaved, ask }: Readonly<{ pipelineId: string; onSaved: (chat: BuilderChatView) => void; ask?: string }>) {
  // Loaded again when a chat changes: one just created has its title once its first message is in.
  const chats = useLoad(
    () => api.builder.list(pipelineId),
    [pipelineId],
    (signal) => signal.type === "builder",
  );
  // undefined: the latest chat; null: a new chat (created with its first message).
  const [selected, setSelected] = useState<string | null | undefined>(ask ? null : undefined);
  // A new chat's kind: a question about the runs, or a change.
  const [question, setQuestion] = useState(Boolean(ask));
  const chatId = selected === undefined ? (chats.data?.[0]?.chatId ?? null) : selected;
  // A chat just created isn't listed until the list is loaded again: it is what was started.
  const asking = chatId === null ? question : (chats.data?.find((c) => c.chatId === chatId)?.readOnly ?? question);
  const start = (asks: boolean) => {
    setSelected(null);
    setQuestion(asks);
  };

  return (
    <div className="card" data-testid="pipeline-chat">
      <div className="card-header">
        <h3 className="card-title">{asking ? "A question about its runs" : "Change it in chat"}</h3>
        <div className="card-actions d-flex gap-2">
          {chats.data && chats.data.length > 1 && (
            <select
              className="form-select form-select-sm"
              value={chatId ?? ""}
              onChange={(e) => setSelected(e.target.value || null)}
              aria-label="Chat"
            >
              {chatId === null && <option value="">{question ? "New question" : "New chat"}</option>}
              {chats.data.map((c) => (
                <option key={c.chatId} value={c.chatId}>
                  {c.readOnly ? `Question: ${c.title}` : c.title}
                </option>
              ))}
            </select>
          )}
          <button type="button" className="btn btn-sm" disabled={chatId === null && !question} onClick={() => start(false)} data-testid="chat-new">
            <IconMessagePlus size={16} className="me-1" />
            New chat
          </button>
          <button type="button" className="btn btn-sm" disabled={chatId === null && question} onClick={() => start(true)} data-testid="chat-ask">
            <IconMessageQuestion size={16} className="me-1" />
            Ask about its runs
          </button>
        </div>
      </div>
      <div className="card-body">
        {chats.data && (
          <BuilderChat
            chatId={chatId}
            pipelineId={pipelineId}
            readOnly={asking}
            initialText={chatId === null && ask && question ? `About the run ${ask}: ` : undefined}
            placeholder={asking ? 'e.g. "Why did it skip the Acme email?"' : 'What to change, e.g. "Also skip LinkedIn notifications"'}
            onCreated={(id) => {
              setSelected(id);
              chats.reload();
            }}
            onSaved={onSaved}
          />
        )}
      </div>
    </div>
  );
}
