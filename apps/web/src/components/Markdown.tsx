import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * M72-T9: the builder's answer as Markdown (GitHub's: lists, tables, code). It is made of React elements only: raw HTML
 * in it is shown as text, never run, and a link keeps only a safe protocol (http, https, mailto and the like: a
 * javascript: link is dropped), as react-markdown does by default;
 * links open in a new tab. Loaded only with the chat (AnswerText).
 */
export default function Markdown({ text }: Readonly<{ text: string }>) {
  return (
    <div className="builder-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
}

const COMPONENTS: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="table-responsive">
      <table className="table table-sm table-bordered mb-2">{children}</table>
    </div>
  ),
  pre: ({ children }) => <pre className="json-block mb-2">{children}</pre>,
};
