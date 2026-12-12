"use client";

import { useEffect, useState, type FormEvent } from "react";
import { CONSENT_VALUE, USER_ID_HEADER } from "@/lib/constants";

type Memory = {
  id: string;
  text: string;
  category: string;
  retention: string;
  consent: string;
  createdAt: string;
  expiresAt: string | null;
};

type DeletionView = {
  deletionId: string;
  memoryId: string;
  steps: string[];
};

type ErrorBody = { error?: string };

const STORAGE_KEY = "omnilens-user-id";

function browserUserId(): string {
  const existing = window.localStorage.getItem(STORAGE_KEY);
  if (existing && /^[\w.-]{1,128}$/.test(existing)) return existing;
  const created = `user_${crypto.randomUUID()}`;
  window.localStorage.setItem(STORAGE_KEY, created);
  return created;
}

async function api<T>(userId: string, path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const headers = new Headers(init?.headers);
  headers.set(USER_ID_HEADER, userId);
  if (init?.body) headers.set("content-type", "application/json");
  const response = await fetch(path, { ...init, headers });
  const body = (await response.json()) as T;
  return { status: response.status, body };
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export default function HomePage() {
  const [userId, setUserId] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [category, setCategory] = useState("Startup Vision");
  const [retention, setRetention] = useState("Permanent");
  const [consent, setConsent] = useState(CONSENT_VALUE);
  const [query, setQuery] = useState("");
  const [savedId, setSavedId] = useState<string | null>(null);
  const [memories, setMemories] = useState<Memory[] | null>(null);
  const [deletion, setDeletion] = useState<DeletionView | null>(null);
  const [verification, setVerification] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setUserId(browserUserId());
  }, []);

  async function onSave(event: FormEvent) {
    event.preventDefault();
    if (!userId) return;
    setBusy(true);
    setError(null);
    setSavedId(null);
    try {
      const { status, body } = await api<{ id?: string; error?: string }>(userId, "/api/v1/memories", {
        method: "POST",
        body: JSON.stringify({ text, category, retention, consent }),
      });
      if (status !== 201 || !body.id) {
        setError(body.error ?? "Could not save this memory");
        return;
      }
      setSavedId(body.id);
    } catch {
      setError("Could not reach OmniLens.");
    } finally {
      setBusy(false);
    }
  }

  async function onRecall() {
    if (!userId) return;
    setBusy(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (query.trim()) params.set("q", query.trim());
      const suffix = params.toString();
      const { status, body } = await api<{ memories?: Memory[]; error?: string }>(
        userId,
        `/api/v1/memories${suffix ? `?${suffix}` : ""}`,
      );
      if (status !== 200 || !body.memories) {
        setError(body.error ?? "Could not recall memories");
        return;
      }
      setMemories(body.memories);
    } catch {
      setError("Could not reach OmniLens.");
    } finally {
      setBusy(false);
    }
  }

  async function onDelete(memoryId: string) {
    if (!userId) return;
    setBusy(true);
    setError(null);
    setVerification(null);
    try {
      const { status, body } = await api<{ deletionId?: string; memoryId?: string; steps?: string[] } & ErrorBody>(
        userId,
        `/api/v1/memories/${encodeURIComponent(memoryId)}`,
        { method: "DELETE" },
      );
      if (status !== 200 || !body.deletionId || !body.memoryId || !body.steps) {
        setError(body.error ?? "Could not delete this memory");
        return;
      }
      setDeletion({ deletionId: body.deletionId, memoryId: body.memoryId, steps: body.steps });
      setMemories((current) => current?.filter((memory) => memory.id !== memoryId) ?? current);
    } catch {
      setError("Could not reach OmniLens.");
    } finally {
      setBusy(false);
    }
  }

  async function onVerify() {
    if (!userId || !deletion) return;
    setBusy(true);
    setError(null);
    try {
      const { status, body } = await api<{ status?: string; error?: string }>(
        userId,
        `/api/v1/deletion/${encodeURIComponent(deletion.deletionId)}/verify`,
      );
      if (status !== 200 || !body.status) {
        setError(body.error ?? "Could not verify deletion");
        return;
      }
      setVerification(body.status);
    } catch {
      setError("Could not reach OmniLens.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <header className="masthead">
        <div className="mark" aria-hidden="true" />
        <div>
          <h1>OmniLens AI</h1>
          <p className="lede">My memory, my consent.</p>
        </div>
      </header>

      <form className="card" onSubmit={onSave}>
        <p className="eyebrow">01</p>
        <h2>Save</h2>
        <label htmlFor="text">Memory</label>
        <textarea
          id="text"
          value={text}
          placeholder="I'm building OmniLens AI"
          onChange={(event) => setText(event.target.value)}
          required
        />
        <label htmlFor="category">Category</label>
        <input
          id="category"
          value={category}
          onChange={(event) => setCategory(event.target.value)}
          autoComplete="off"
          required
        />
        <label htmlFor="retention">Retention</label>
        <select id="retention" value={retention} onChange={(event) => setRetention(event.target.value)}>
          <option value="Permanent">Permanent</option>
          <option value="30d">30 days</option>
          <option value="90d">90 days</option>
          <option value="1y">1 year</option>
        </select>
        <label htmlFor="consent">Consent</label>
        <select id="consent" value={consent} onChange={(event) => setConsent(event.target.value)}>
          <option value={CONSENT_VALUE}>User Approved</option>
          <option value="Withheld">Withheld</option>
        </select>
        <button className="primary" type="submit" disabled={!userId || busy} data-testid="save">
          Save
        </button>
        {savedId ? (
          <div className="banner" data-testid="saved" role="status">
            Saved ✓
            <div className="mono">{savedId}</div>
          </div>
        ) : null}
      </form>

      <section className="card">
        <p className="eyebrow">02</p>
        <h2>Recall</h2>
        <div className="row">
          <input
            aria-label="Search memories"
            value={query}
            placeholder="OmniLens"
            onChange={(event) => setQuery(event.target.value)}
          />
          <button className="secondary" type="button" onClick={onRecall} disabled={!userId || busy} data-testid="recall">
            Recall
          </button>
        </div>
        {memories && memories.length === 0 ? (
          <p className="empty" data-testid="empty">No memories</p>
        ) : null}
        {memories?.map((memory) => (
          <article className="memory" key={memory.id} data-testid="memory">
            <div className="meta">
              <span>{memory.category}</span>
              <span>{memory.retention}</span>
              {memory.expiresAt ? <span>Expires {formatWhen(memory.expiresAt)}</span> : null}
            </div>
            <p>{memory.text}</p>
            <button
              className="danger"
              type="button"
              onClick={() => onDelete(memory.id)}
              disabled={busy}
              data-testid="delete"
            >
              Delete this memory
            </button>
          </article>
        ))}
      </section>

      {deletion ? (
        <section className="card" data-testid="deletion">
          <p className="eyebrow">03</p>
          <h2>Delete</h2>
          <div className="mono">{deletion.deletionId}</div>
          <ol className="steps">
            {deletion.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <button className="primary" type="button" onClick={onVerify} disabled={busy} data-testid="verify">
            Verify deletion
          </button>
          {verification ? (
            <div className="banner" data-testid="verification" role="status">
              Verification: {verification}
            </div>
          ) : null}
        </section>
      ) : null}

      {error ? (
        <div className="alert" role="alert" data-testid="error">
          {error}
        </div>
      ) : null}

      <footer>
        {userId ? `Scoped to this browser (${userId.slice(0, 13)}…). Nothing is saved without User Approved consent.` : "Preparing a private scope for this browser…"}
      </footer>
    </main>
  );
}
