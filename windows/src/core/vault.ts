import { Bridge } from "./bridge";

export interface VaultNote {
  filename: string;
  title: string;
  tags: string[];
  updated_at: number;
  preview: string;
}

export interface VaultSyncSummary {
  uploaded: number;
  downloaded: number;
  unchanged: number;
  synced_at: number;
}

type SyncState =
  | { kind: "ocioso" | "sincronizando" }
  | { kind: "sucesso"; summary: VaultSyncSummary }
  | { kind: "erro"; message: string };

interface Draft {
  note: VaultNote;
  content: string;
  saved: string;
}

const SAVE_DELAY = 650;
const SEARCH_DELAY = 150;
const SEARCH_CACHE_LIMIT = 1_000_000;
const normalize = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-BR");
const message = (error: unknown, fallback: string) => typeof error === "string" && error ? error : fallback;

export class VaultState {
  notes: VaultNote[] = [];
  draft: Draft | null = null;
  query = "";
  tag: string | null = null;
  problem = "";
  saveError = "";
  listError = "";
  searchError = false;
  searching = false;
  activity: "abrindo" | "criando" | "voltando" | "excluindo" | null = null;
  syncState: SyncState = { kind: "ocioso" };
  #visible = false;
  #listeners = new Set<() => void>();
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  #writing: Promise<boolean> | null = null;
  #listing: Promise<void> | null = null;
  #searchTimer: ReturnType<typeof setTimeout> | undefined;
  #searchRevision = 0;
  #matches = new Set<string>();
  #words: string[] = [];
  #tags: string[] = [];
  #cache = new Map<string, { updated: number; text: string }>();
  #cacheSize = 0;

  get listing() { return this.#listing !== null; }
  get writing() { return this.#writing !== null; }
  get dirty() { return !!this.draft && this.draft.content !== this.draft.saved; }
  get listBusy() { return this.listing || this.activity !== null || this.syncState.kind === "sincronizando"; }
  get filteredNotes() {
    return this.notes.filter((note) => this.#matchesTags(note) &&
      (this.#matches.has(note.filename) || this.#matchesText(note)));
  }

  subscribe(listener: () => void) { this.#listeners.add(listener); }
  #notify() { for (const listener of this.#listeners) listener(); }

  setVisible(visible: boolean) {
    if (this.#visible === visible) return;
    this.#visible = visible;
    if (!visible) {
      this.#stopSearch();
      void this.flush();
    } else if (!this.draft && !this.listBusy) {
      void this.refresh();
    }
  }

  refresh(): Promise<void> {
    if (this.#listing) return this.#listing;
    this.listError = "";
    this.#listing = Bridge.vaultListNotes().then((notes) => {
      this.notes = notes;
    }, (error: unknown) => {
      this.listError = message(error, "Não foi possível carregar as notas locais.");
    }).finally(() => {
      this.#listing = null;
      this.#updateSearch();
    });
    this.#notify();
    return this.#listing;
  }

  setQuery(query: string) {
    if (query === this.query) return;
    this.query = query;
    this.#updateSearch();
  }

  setTag(tag: string | null) {
    this.tag = this.tag === tag ? null : tag;
    this.#updateSearch();
  }

  async open(note: VaultNote) {
    if (this.draft || this.listBusy) return;
    await this.#openDraft("abrindo", async () => {
      const content = await Bridge.vaultReadNote(note.filename);
      return { note, content, saved: content };
    });
  }

  async create(input: string) {
    const title = input.trim().replace(/\s+/g, " ");
    if (!title || this.draft || this.listBusy) return;
    await this.#openDraft("criando", async () => {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const content = `# ${title}\n\n`;
      const note = await Bridge.vaultSaveNote(`nota-${id}.md`, content);
      this.#upsert(note);
      return { note, content, saved: content };
    });
  }

  async #openDraft(activity: "criando" | "abrindo", load: () => Promise<Draft>) {
    this.#stopSearch();
    this.activity = activity;
    this.problem = "";
    this.saveError = "";
    this.#notify();
    try {
      this.draft = await load();
    } catch (error) {
      this.problem = message(error, activity === "criando" ? "Não foi possível criar o card." : "Não foi possível abrir a nota.");
    } finally {
      this.activity = null;
      this.#updateSearch();
    }
  }

  edit(content: string) {
    if (!this.draft || this.activity || this.draft.content === content) return;
    this.draft.content = content;
    this.saveError = "";
    clearTimeout(this.#saveTimer);
    if (this.dirty) this.#saveTimer = setTimeout(() => void this.flush(), SAVE_DELAY);
    this.#notify();
  }

  async flush(): Promise<boolean> {
    clearTimeout(this.#saveTimer);
    while (this.draft && this.activity !== "excluindo" && (this.#writing || this.dirty)) {
      if (!this.#writing) {
        this.#writing = this.#write(this.draft);
        this.#notify();
      }
      if (!await this.#writing) return false;
    }
    return !this.dirty;
  }

  async #write(draft: Draft): Promise<boolean> {
    const content = draft.content;
    this.saveError = "";
    try {
      const note = await Bridge.vaultSaveNote(draft.note.filename, content);
      draft.saved = content;
      draft.note = note;
      this.#upsert(note);
      this.#remember(note, content);
      return true;
    } catch (error) {
      this.saveError = message(error, "Não foi possível salvar a nota. Tente novamente.");
      return false;
    } finally {
      this.#writing = null;
      this.#notify();
    }
  }

  async back() {
    if (!this.draft || this.activity) return;
    this.activity = "voltando";
    this.problem = "";
    this.#notify();
    if (await this.flush()) this.draft = null;
    this.activity = null;
    this.#updateSearch();
  }

  async remove() {
    if (!this.draft || this.activity) return;
    const { filename } = this.draft.note;
    this.activity = "excluindo";
    this.problem = "";
    clearTimeout(this.#saveTimer);
    this.#notify();
    try {
      await this.#writing;
      await Bridge.vaultDeleteNote(filename);
      this.notes = this.notes.filter((note) => note.filename !== filename);
      this.#forget(filename);
      this.draft = null;
      this.saveError = "";
    } catch (error) {
      this.problem = message(error, "Não foi possível excluir a cópia local.");
    } finally {
      this.activity = null;
      this.#updateSearch();
    }
  }

  async sync() {
    if (this.draft || this.listBusy) return;
    this.#stopSearch();
    this.problem = "";
    this.syncState = { kind: "sincronizando" };
    this.#notify();
    try {
      this.syncState = { kind: "sucesso", summary: await Bridge.vaultSync() };
    } catch (error) {
      this.syncState = { kind: "erro", message: error === "Entre com Google para sincronizar o Vault."
        ? "Entre em Configurações → Geral → Conta Google para sincronizar."
        : message(error, "Não foi possível sincronizar as notas. Tente novamente.") };
    }
    // A sync can transfer a few files before reporting a failure.
    await this.refresh();
  }

  #upsert(note: VaultNote) {
    this.notes = [note, ...this.notes.filter((entry) => entry.filename !== note.filename)]
      .sort((a, b) => b.updated_at - a.updated_at || a.filename.localeCompare(b.filename, "pt-BR"));
  }

  #matchesTags(note: VaultNote) {
    if (!this.tag && this.#tags.length === 0) return true;
    const tags = note.tags.map(normalize);
    return (!this.tag || tags.includes(normalize(this.tag))) &&
      this.#tags.every((prefix) => tags.some((tag) => tag.startsWith(prefix)));
  }

  #matchesText(note: VaultNote, content = "") {
    if (!this.#words.length) return true;
    const metadata = normalize([note.title, note.preview, ...note.tags].join("\n"));
    return this.#words.every((word) => metadata.includes(word) || content.includes(word));
  }

  #stopSearch() {
    clearTimeout(this.#searchTimer);
    this.#searchRevision++;
    this.searching = false;
  }

  #updateSearch() {
    this.#stopSearch();
    const terms = normalize(this.query).trim().split(/\s+/).filter(Boolean);
    this.#words = terms.filter((term) => !term.startsWith("#"));
    this.#tags = terms.filter((term) => term.startsWith("#") && term.length > 1).map((term) => term.slice(1));
    this.#matches.clear();
    this.searchError = false;
    const unread: VaultNote[] = [];
    if (this.#visible && !this.draft && !this.listBusy && this.#words.length) {
      for (const note of this.notes) {
        if (!this.#matchesTags(note) || this.#matchesText(note)) continue;
        const known = this.#cache.get(note.filename);
        if (known?.updated !== note.updated_at) unread.push(note);
        else if (this.#matchesText(note, known.text)) this.#matches.add(note.filename);
      }
    }
    if (unread.length) {
      this.searching = true;
      const revision = this.#searchRevision;
      this.#searchTimer = setTimeout(() => void this.#searchBody(unread, revision), SEARCH_DELAY);
    }
    this.#notify();
  }

  async #searchBody(notes: VaultNote[], revision: number) {
    let newMatches = 0;
    for (const note of notes) {
      if (revision !== this.#searchRevision) return;
      try {
        const content = await Bridge.vaultReadNote(note.filename);
        if (revision !== this.#searchRevision) return;
        if (this.#matchesText(note, this.#remember(note, content))) {
          this.#matches.add(note.filename);
          if (++newMatches % 5 === 0) this.#notify();
        }
      } catch {
        if (revision !== this.#searchRevision) return;
        this.searchError = true;
      }
    }
    this.searching = false;
    this.#notify();
  }

  #forget(filename: string) {
    this.#cacheSize -= this.#cache.get(filename)?.text.length ?? 0;
    this.#cache.delete(filename);
  }

  #remember(note: VaultNote, content: string) {
    const text = normalize(content);
    this.#forget(note.filename);
    if (text.length <= SEARCH_CACHE_LIMIT) {
      for (const filename of this.#cache.keys()) {
        if (this.#cacheSize + text.length <= SEARCH_CACHE_LIMIT) break;
        this.#forget(filename);
      }
      this.#cache.set(note.filename, { updated: note.updated_at, text });
      this.#cacheSize += text.length;
    }
    return text;
  }
}
