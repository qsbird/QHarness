import type { Snapshot } from "./workspace.js";

type Git = (args: string[], input?: string) => string;
type Trees = Omit<Snapshot, "id">;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const states = "refs/qharness/states/";
const bases = "refs/qharness/bases/";
const aliases = "refs/qharness/legacy-rounds/";
const oldRounds = "refs/qharness/rounds/";

// Git traverses the index and worktree entries for GC. A gitlink records HEAD's
// identity, but does not retain the commit, so pin the actual base independently.
export class GitRounds {
  private checkedLegacy = false;
  constructor(private git: Git) {}

  private manifest({ head, indexTree, worktree }: Trees) {
    return this.git(["mktree"], `160000 commit ${head}\thead\n040000 tree ${indexTree}\tindex\n040000 tree ${worktree}\tworktree\n`);
  }

  private publish(s: Snapshot, old?: string) {
    const commands = [`update ${states}${s.id} ${s.id}`, `update ${bases}${s.head} ${s.head}`];
    if (old) {
      // An older binary can republish an already migrated round from another
      // worktree. Verify its existing alias in the same transaction.
      const alias = aliases + old;
      const present = this.git(["for-each-ref", "--format=%(objectname)", alias]);
      commands.push(`${present ? "verify" : "create"} ${alias} ${s.id}`, `delete ${oldRounds}${old} ${old}`);
    }
    try {
      this.git(["update-ref", "--stdin"], commands.join("\n") + "\n");
    } catch (error) {
      // Linked worktrees share private refs. Another opener may already have
      // committed exactly this migration, including the compare-and-delete.
      if (!old || this.git(["for-each-ref", "--format=%(objectname)", aliases + old, oldRounds + old]) !== s.id)
        throw error;
    }
  }

  save(trees: Trees): Snapshot {
    const snapshot = { ...trees, id: this.manifest(trees) };
    this.publish(snapshot);
    return snapshot;
  }

  upgrade() {
    if (this.checkedLegacy) return;
    const format = "%(refname)%09%(objectname)%09%(objecttype)%09%(tree)%09%(parent)%09%(authoremail)%09%(authordate:unix)%09%(subject)";
    const records = this.git(["for-each-ref", "--format=" + format, oldRounds]);
    const rounds = [];
    for (const line of records.split(/\r?\n/)) {
      const [ref, old, type, worktree, parents, author, date, subject] = line.split("\t");
      if (!old || ref !== oldRounds + old || !oid.test(old) || type !== "commit" ||
          author !== "<local@qharness.invalid>" || date !== "946684800" || subject !== "QHarness round") continue;
      const [head, stage, extra] = parents.split(" ");
      if (!extra && oid.test(head) && oid.test(stage) && oid.test(worktree)) rounds.push({ old, head, stage, worktree });
    }
    if (rounds.length) {
      const staged = new Map<string, { head: string; indexTree: string }>();
      const ids = [...new Set(rounds.map(r => r.stage))];
      const output = this.git(["log", "--no-walk=unsorted", "--no-notes", "--no-show-signature",
        "--no-decorate", "--color=never", "--format=%H%x09%P%x09%T%x09%ae%x09%at%x09%s", "--stdin"], ids.join("\n") + "\n");
      for (const line of output.split(/\r?\n/)) {
        const [id, head, indexTree, author, date, subject] = line.split("\t");
        if (oid.test(indexTree) && author === "local@qharness.invalid" && date === "946684800" && subject === "QHarness index")
          staged.set(id, { head, indexTree });
      }
      for (const { old, head, stage, worktree } of rounds) {
        const parent = staged.get(stage);
        if (!parent || parent.head !== head) continue;
        const trees = { head, indexTree: parent.indexTree, worktree };
        this.publish({ ...trees, id: this.manifest(trees) }, old);
      }
    }
    this.checkedLegacy = true;
  }

  load(id: string): Snapshot {
    this.upgrade();
    const refs = this.git(["for-each-ref", "--format=%(refname) %(objectname) %(objecttype)", states + id, aliases + id]);
    const [ref, target, type] = refs.split(" ");
    if (type !== "tree" || !oid.test(target) || !(ref === states + id && target === id || ref === aliases + id))
      throw Error("找不到有效的 Git 轮次引用: " + id);
    const entries = this.git(["ls-tree", target]).split(/\r?\n/);
    if (entries.length !== 3) throw Error("Git 轮次树损坏: " + id);
    const entry = (index: number, name: string, header: string) => {
      const [object, actualName] = entries[index].split("\t");
      const hash = object.slice(header.length);
      if (actualName !== name || !object.startsWith(header) || !oid.test(hash))
        throw Error("Git 轮次缺少有效的 " + name + ": " + id);
      return hash;
    };
    return { id: target, head: entry(0, "head", "160000 commit "),
      indexTree: entry(1, "index", "040000 tree "), worktree: entry(2, "worktree", "040000 tree ") };
  }
}
