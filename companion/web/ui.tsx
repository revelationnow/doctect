import React from 'react';

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong.');

export function Field({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactElement<{ id?: string; 'aria-describedby'?: string }> }) {
  const id = React.useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {React.cloneElement(children, { id, 'aria-describedby': hint ? `${id}-hint` : undefined })}
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}

export const Problem = ({ children }: { children: React.ReactNode }) => <p className="problem" role="alert">{children}</p>;

/** A form whose submit runs once at a time and shows why it failed. */
export function ActionForm({ action, submit, children }: { action(): Promise<void>; submit: string; children: React.ReactNode }) {
  const [busy, setBusy] = React.useState(false), [problem, setProblem] = React.useState('');
  const run = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setProblem('');
    try { await action(); } catch (error) { setProblem(messageOf(error)); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={event => { void run(event); }}>
      {children}
      {problem && <Problem>{problem}</Problem>}
      <button className="primary" disabled={busy}>{submit}</button>
    </form>
  );
}
