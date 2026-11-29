import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

/**
 * End-to-end checks against a running dev server. Skipped automatically when
 * nothing is listening, so `npm test` still works on a bare checkout.
 *
 *   npm run dev            # in one shell
 *   npm test               # in another
 */
const BASE = process.env.JIJI_TEST_BASE_URL ?? "http://localhost:3000";

/** Every test user's email starts with this, so the cleanup can find them all. */
const TEST_EMAIL_PREFIX = "e2e-";
const unique = () => `${TEST_EMAIL_PREFIX}${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

/** Every issue the suite creates goes into this dashboard (named with the e2e- prefix). */
let testDashboardId = "";
const TEST_DASHBOARD_PREFIX = "e2e-";

let reachable = false;
/** The dev-login provider is deliberately off in a production build, so the
 *  authenticated tests have nothing to sign in with there. */
let devLoginAvailable = false;

before(async () => {
  reachable = await fetch(`${BASE}/api/auth/session`)
    .then((response) => response.ok)
    .catch(() => false);
  if (!reachable) {
    console.log(`  (skipping: no server at ${BASE})`);
    return;
  }

  const probe = createClient();
  const response = await probe.devLogin("Probe", `${TEST_EMAIL_PREFIX}probe@example.com`);
  devLoginAvailable = response.status === 302 && Boolean((await probe.session())?.user);
  if (!devLoginAvailable) {
    console.log("  (skipping signed-in tests: the dev-login provider is disabled here)");
  }
  if (!devLoginAvailable) return;

  // Created here rather than in a second top-level `before`: this must run after
  // the dev-login probe above has set `devLoginAvailable`.
  const { prisma } = await import("@/lib/prisma");
  const dashboard = await prisma.dashboard.create({
    data: { name: `${TEST_DASHBOARD_PREFIX}${process.pid}-${Date.now()}` },
  });
  testDashboardId = dashboard.id;
});

/**
 * Whether the signed-in tests can run. Called inline as
 * `if (!canAuth()) return t.skip(...)` — `t.skip()` only aborts the test body
 * when it is reached in the test's own call stack.
 */
function canAuth() {
  return reachable && devLoginAvailable;
}

/** Minimal cookie jar: enough for one signed-in session. */
function createClient() {
  const jar = new Map<string, string>();

  function cookieHeader() {
    return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  function absorb(response: Response) {
    for (const raw of response.headers.getSetCookie()) {
      const [pair] = raw.split(";");
      const index = pair!.indexOf("=");
      const name = pair!.slice(0, index);
      const value = pair!.slice(index + 1);
      if (value === "") jar.delete(name);
      else jar.set(name, value);
    }
  }

  return {
    async request(path: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers);
      if (jar.size) headers.set("cookie", cookieHeader());
      // Only default to JSON; the sign-in POST sends a form body and needs its
      // own content-type or Auth.js cannot read the CSRF token.
      if (init.body && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      const response = await fetch(`${BASE}${path}`, { ...init, headers, redirect: "manual" });
      absorb(response);
      return response;
    },
    get: (path: string) => fetch(`${BASE}${path}`, { headers: { cookie: cookieHeader() } }),
    /** Sign in through the dev-login credentials provider. */
    async devLogin(name: string, email: string) {
      const csrf = await (await this.request("/api/auth/csrf")).json();
      const body = new URLSearchParams({ csrfToken: csrf.csrfToken, name, email });
      const response = await this.request("/api/auth/callback/dev-login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      return response;
    },
    async session() {
      return (await (await this.request("/api/auth/session")).json()) as {
        user?: { id: string; email: string };
      } | null;
    },
  };
}


type TestRole = "ADMIN" | "MEMBER" | "VIEWER";
type Client = ReturnType<typeof createClient>;

/**
 * Sign a fresh dev user in and give them `role`. The role is set through
 * Prisma because nothing in the API lets a user promote themselves.
 * Returns the user's id.
 */
async function signInAs(client: Client, name: string, role: TestRole = "MEMBER") {
  await client.devLogin(name, `${unique()}@example.com`);
  const id = (await client.session())?.user?.id;
  assert.ok(id, `expected ${name} to be signed in`);
  const { prisma } = await import("@/lib/prisma");
  await prisma.user.update({ where: { id }, data: { role } });
  return id;
}

const created: string[] = [];

after(async () => {
  if (!reachable) return;
  const { prisma } = await import("@/lib/prisma");
  // Through Prisma, not the API: most test users are Members, who may not
  // delete issues someone else reported.
  await prisma.issue.deleteMany({ where: { id: { in: created } } });

  // Case-insensitive: the case-only rename test upper-cases names to "E2E-...".
  const testDashboards = {
    name: { startsWith: TEST_DASHBOARD_PREFIX, mode: "insensitive" as const },
  };
  await prisma.issue.deleteMany({ where: { dashboard: testDashboards } });
  await prisma.dashboard.deleteMany({ where: testDashboards });

  // Signing in provisions a User row, so the suite would otherwise pile up a
  // stray dev user on every run. Reporter/assignee links are SetNull on delete.
  const { count } = await prisma.user.deleteMany({
    where: { id: { startsWith: `dev-${TEST_EMAIL_PREFIX}` } },
  });
  if (count) console.log(`  (cleaned up ${count} test user(s))`);
});

describe("authentication", () => {
  it("returns no session for an anonymous visitor", async (t) => {
    if (!reachable) return t.skip("no server");
    const response = await fetch(`${BASE}/api/auth/session`);
    assert.equal(response.status, 200);
    assert.equal(await response.json(), null);
  });

  it("refuses anonymous API access with 401", async (t) => {
    if (!reachable) return t.skip("no server");
    for (const [method, path] of [
      ["GET", "/api/issues"],
      ["POST", "/api/issues"],
      ["DELETE", "/api/issues/whatever"],
      ["PATCH", "/api/issues/whatever"],
    ] as const) {
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" || method === "DELETE" ? undefined : "{}",
        redirect: "manual",
      });
      assert.equal(response.status, 401, `${method} ${path}`);
      assert.deepEqual(await response.json(), { error: "Unauthorized" });
    }
  });

  it("redirects anonymous page visits to the login page", async (t) => {
    if (!reachable) return t.skip("no server");
    for (const path of ["/", "/board", "/issues/new", "/dashboards"]) {
      const response = await fetch(`${BASE}${path}`, { redirect: "manual" });
      assert.equal(response.status, 307, path);
      assert.match(response.headers.get("location") ?? "", /\/login/, path);
    }
  });

  it("signs a dev user in and provisions their row", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const client = createClient();
    const email = `${unique()}@example.com`;
    const response = await client.devLogin("E2E User", email);
    assert.equal(response.status, 302);

    const session = await client.session();
    assert.ok(session?.user, "expected a session");
    assert.equal(session.user.email, email);
    // The session id must address a real row, or every write fails on a foreign key.
    const created2 = await client.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId: testDashboardId, title: "provisioning check" }),
    });
    assert.equal(created2.status, 201, "a dev session must be able to create an issue");
    const { issue } = (await created2.json()) as { issue: { id: string } };
    created.push(issue.id);
  });
});

describe("issue lifecycle", () => {
  const client = createClient();

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(client, "E2E CRUD");
  });

  it("creates, reads, updates and deletes an issue", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");

    const create = await client.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId: testDashboardId,
        title: "  Round trip  ",
        description: "  spaced  ",
        priority: "HIGH",
        dueDate: "2026-06-01",
      }),
    });
    assert.equal(create.status, 201);
    const { issue } = (await create.json()) as {
      issue: { id: string; title: string; description: string; status: string; number: number };
    };
    created.push(issue.id);
    assert.equal(issue.title, "Round trip", "title should be trimmed");
    assert.equal(issue.status, "TODO", "status should default");
    assert.ok(issue.number > 0);

    const read = await client.request(`/api/issues/${issue.id}`);
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as { issue: { title: string } }).issue.title, "Round trip");

    const patch = await client.request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "Renamed" }),
    });
    assert.equal(patch.status, 200);
    const patched = ((await patch.json()) as { issue: { title: string; status: string } }).issue;
    assert.equal(patched.title, "Renamed");
    assert.equal(patched.status, "TODO", "a patch must not reset status");

    const remove = await client.request(`/api/issues/${issue.id}`, { method: "DELETE" });
    assert.equal(remove.status, 204);
    created.splice(created.indexOf(issue.id), 1);

    assert.equal((await client.request(`/api/issues/${issue.id}`)).status, 404);
  });

  it("404s on an unknown issue and 400s on bad input", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    assert.equal((await client.request("/api/issues/does-not-exist")).status, 404);
    assert.equal(
      (await client.request("/api/issues/does-not-exist", { method: "PATCH", body: "{}" })).status,
      400,
      "validation runs before the existence check",
    );
    assert.equal(
      (await client.request("/api/issues", { method: "POST", body: JSON.stringify({ dashboardId: testDashboardId, title: "" }) }))
        .status,
      400,
    );
  });

  it("requires an existing dashboard", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const body of [{ title: "no dashboard" }, { title: "bad dashboard", dashboardId: "nope" }]) {
      const response = await client.request("/api/issues", {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
      const json = (await response.json()) as { fields?: Record<string, string> };
      assert.ok(json.fields?.dashboardId, "expected fields.dashboardId");
    }
  });

  it("returns the issue's dashboard", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const response = await client.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId: testDashboardId, title: "dashboard check" }),
    });
    assert.equal(response.status, 201);
    const { issue } = (await response.json()) as {
      issue: { id: string; dashboard: { id: string; name: string } };
    };
    created.push(issue.id);
    assert.equal(issue.dashboard.id, testDashboardId);
    assert.match(issue.dashboard.name, new RegExp(`^${TEST_DASHBOARD_PREFIX}`));
  });

  it("never lets the client forge the reporter", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const response = await client.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId: testDashboardId, title: "forged reporter", reporterId: "someone-else" }),
    });
    assert.equal(response.status, 201);
    const { issue } = (await response.json()) as {
      issue: { id: string; reporter: { id: string } | null };
    };
    created.push(issue.id);
    const session = await client.session();
    assert.equal(issue.reporter?.id, session!.user!.id);
  });
});

describe("workflow enforcement", () => {
  const client = createClient();
  let issueId = "";

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(client, "E2E Flow");
    const response = await client.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId: testDashboardId, title: "workflow check" }),
    });
    issueId = ((await response.json()) as { issue: { id: string } }).issue.id;
    created.push(issueId);
  });

  it("rejects a move the workflow forbids", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const response = await client.request(`/api/issues/${issueId}/transition`, {
      method: "POST",
      body: JSON.stringify({ status: "DONE" }),
    });
    // 409, not 400: the request is well-formed, the workflow just forbids it.
    assert.equal(response.status, 409, "To Do cannot jump straight to Done");
  });

  it("accepts a legal move and reflects it in the issue", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const response = await client.request(`/api/issues/${issueId}/transition`, {
      method: "POST",
      body: JSON.stringify({ status: "IN_PROGRESS" }),
    });
    assert.equal(response.status, 200);
    assert.equal(
      ((await response.json()) as { issue: { status: string } }).issue.status,
      "IN_PROGRESS",
    );
  });

  it("rejects an unknown status", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const status of ["ARCHIVED", "constructor", "toString", ""]) {
      const response = await client.request(`/api/issues/${issueId}/transition`, {
        method: "POST",
        body: JSON.stringify({ status }),
      });
      assert.equal(response.status, 400, status);
    }
  });
});

describe("filters and sorting", () => {
  const client = createClient();

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(client, "E2E Filters");
  });

  it("ignores inherited Object.prototype keys instead of 500ing", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    // Regression: these reached Prisma as enum/column values and threw.
    for (const query of [
      "status=constructor",
      "status=toString",
      "status=__proto__",
      "priority=valueOf",
      "sort=constructor",
      "sort=toString",
      "sort=hasOwnProperty",
      "direction=constructor&sort=title",
    ]) {
      const response = await client.request(`/api/issues?${query}`);
      assert.equal(response.status, 200, query);
    }
  });

  it("treats a wildcard-only search as matching nothing", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const response = await client.request("/api/issues?q=%25");
    const { total } = (await response.json()) as { total: number };
    assert.equal(total, 0, "'%' must not match every issue");

    const all = await client.request("/api/issues");
    assert.ok(((await all.json()) as { total: number }).total > 0, "sanity: there are issues");
  });

  it("filters by a real status and by the unassigned sentinel", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const status of ["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE"]) {
      const response = await client.request(`/api/issues?status=${status}`);
      assert.equal(response.status, 200);
      const { issues } = (await response.json()) as { issues: { status: string }[] };
      for (const issue of issues) assert.equal(issue.status, status);
    }
    const unassigned = await client.request("/api/issues?assigneeId=none");
    assert.equal(unassigned.status, 200);
  });
});

describe("assignee handling", () => {
  const client = createClient();

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(client, "E2E Assignee");
  });

  it("rejects an assignee that is not a user, with 400 not 500", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const create = await client.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId: testDashboardId, title: "assignee check" }),
    });
    const id = ((await create.json()) as { issue: { id: string } }).issue.id;
    created.push(id);

    // Regression: assigneeId is a foreign key, so an unknown id used to surface
    // as a Postgres constraint violation and a 500.
    for (const assigneeId of ["does-not-exist", "constructor", "__proto__", "toString"]) {
      const response = await client.request(`/api/issues/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ assigneeId }),
      });
      assert.equal(response.status, 400, assigneeId);
      const body = (await response.json()) as { fields?: Record<string, string> };
      assert.ok(body.fields?.assigneeId, "expected a field-level message");
    }
  });

  it("accepts both ways of clearing an assignee", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const create = await client.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId: testDashboardId, title: "clear assignee", assigneeId: "" }),
    });
    const id = ((await create.json()) as { issue: { id: string; assignee: unknown } }).issue;
    created.push(id.id);
    assert.equal(id.assignee, null, "an empty string means unassigned");

    // "none" is the sentinel the filter UI uses; writes should accept it too.
    const patched = await client.request(`/api/issues/${id.id}`, {
      method: "PATCH",
      body: JSON.stringify({ assigneeId: "none" }),
    });
    assert.equal(patched.status, 200);
  });
});

describe("pages render", () => {
  const client = createClient();

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(client, "E2E Pages");
  });

  it("serves the main pages to a signed-in user", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const path of ["/", "/board", "/issues/new", "/login"]) {
      const response = await client.get(path);
      assert.equal(response.status, 200, path);
    }
  });

  it("serves an issue detail page", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const list = (await (await client.request("/api/issues")).json()) as {
      issues: { id: string; number: number }[];
    };
    const issue = list.issues[0];
    assert.ok(issue, "expected at least one seeded issue");
    const response = await client.get(`/issues/${issue.id}`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), new RegExp(`JIJI-${issue.number}`));
  });
});

describe("dashboards", () => {
  const client = createClient();
  /** Unique per run so names never collide with real dashboards or earlier runs. */
  const tag = () => `${TEST_DASHBOARD_PREFIX}${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

  type DashboardBody = {
    dashboard: { id: string; name: string; description: string | null; issueCount: number };
  };

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(client, "E2E Dashboards", "ADMIN");
  });

  it("creates a dashboard and lists it, sorted by name", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const name = `${tag()} Website`;
    const response = await client.request("/api/dashboards", {
      method: "POST",
      body: JSON.stringify({ name, description: "Marketing site" }),
    });
    assert.equal(response.status, 201);
    const { dashboard } = (await response.json()) as DashboardBody;
    assert.equal(dashboard.name, name);
    assert.equal(dashboard.description, "Marketing site");
    assert.equal(dashboard.issueCount, 0);

    const list = await client.request("/api/dashboards");
    assert.equal(list.status, 200);
    const { dashboards } = (await list.json()) as { dashboards: { id: string; name: string }[] };
    assert.ok(dashboards.some((d) => d.id === dashboard.id), "new dashboard is listed");
    const names = dashboards.map((d) => d.name);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })));
  });

  it("rejects invalid input with 400 and stores nothing", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const before = ((await (await client.request("/api/dashboards")).json()) as { dashboards: unknown[] })
      .dashboards.length;
    for (const [body, field] of [
      [{}, "name"],
      [{ name: "   " }, "name"],
      [{ name: "a".repeat(81) }, "name"],
      [{ name: `${tag()} long`, description: "a".repeat(501) }, "description"],
    ] as const) {
      const response = await client.request("/api/dashboards", {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
      const json = (await response.json()) as { fields?: Record<string, string> };
      assert.ok(json.fields?.[field], `expected fields.${field}`);
    }
    const after = ((await (await client.request("/api/dashboards")).json()) as { dashboards: unknown[] })
      .dashboards.length;
    assert.equal(after, before);
  });

  it("rejects a duplicate name regardless of case with 409", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const name = `${tag()} Web`;
    const first = await client.request("/api/dashboards", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    assert.equal(first.status, 201);
    const second = await client.request("/api/dashboards", {
      method: "POST",
      body: JSON.stringify({ name: name.toUpperCase() }),
    });
    assert.equal(second.status, 409);
    const json = (await second.json()) as { error: string; fields?: Record<string, string> };
    assert.equal(json.error, "Name already in use");
    assert.ok(json.fields?.name);
  });

  it("lets exactly one of several concurrent same-name creates win", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const name = `${tag()} Race`;
    const statuses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        client
          .request("/api/dashboards", {
            method: "POST",
            body: JSON.stringify({ name: i % 2 ? name.toUpperCase() : name }),
          })
          .then((response) => response.status),
      ),
    );
    assert.deepEqual(
      statuses.toSorted(),
      [201, 409, 409, 409, 409],
      `got ${statuses.join(", ")}: a 500 means the unique violation was not mapped`,
    );
  });

  async function createDashboard(name = `${tag()} dash`) {
    const response = await client.request("/api/dashboards", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    assert.equal(response.status, 201);
    return ((await response.json()) as DashboardBody).dashboard;
  }

  async function createIssueIn(dashboardId: string, title = "dashboard member") {
    const response = await client.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId, title }),
    });
    assert.equal(response.status, 201);
    const { issue } = (await response.json()) as { issue: { id: string } };
    created.push(issue.id);
    return issue;
  }

  it("renames a dashboard and validates the patch", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const dashboard = await createDashboard();
    const newName = `${tag()} Site`;

    const patch = await client.request(`/api/dashboards/${dashboard.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: newName }),
    });
    assert.equal(patch.status, 200);
    assert.equal(((await patch.json()) as DashboardBody).dashboard.name, newName);

    const read = await client.request(`/api/dashboards/${dashboard.id}`);
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as DashboardBody).dashboard.name, newName);

    const empty = await client.request(`/api/dashboards/${dashboard.id}`, {
      method: "PATCH",
      body: "{}",
    });
    assert.equal(empty.status, 400);

    const unknown = await client.request("/api/dashboards/does-not-exist", {
      method: "PATCH",
      body: JSON.stringify({ name: `${tag()} x` }),
    });
    assert.equal(unknown.status, 404);
    assert.equal((await client.request("/api/dashboards/does-not-exist")).status, 404);
  });

  it("409s a rename onto another dashboard's name but allows a case-only rename", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await createDashboard();
    const b = await createDashboard();

    const clash = await client.request(`/api/dashboards/${b.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: a.name.toUpperCase() }),
    });
    assert.equal(clash.status, 409);

    const recase = await client.request(`/api/dashboards/${b.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: b.name.toUpperCase() }),
    });
    assert.equal(recase.status, 200);
  });

  it("deletes an empty dashboard", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const dashboard = await createDashboard();
    const remove = await client.request(`/api/dashboards/${dashboard.id}`, { method: "DELETE" });
    assert.equal(remove.status, 204);
    assert.equal((await client.request(`/api/dashboards/${dashboard.id}`)).status, 404);
  });

  it("refuses to delete a dashboard that still has issues", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const dashboard = await createDashboard();
    const issues = [await createIssueIn(dashboard.id), await createIssueIn(dashboard.id)];

    const remove = await client.request(`/api/dashboards/${dashboard.id}`, { method: "DELETE" });
    assert.equal(remove.status, 409);
    assert.deepEqual(await remove.json(), { error: "Dashboard still has issues", issueCount: 2 });

    const read = await client.request(`/api/dashboards/${dashboard.id}`);
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as DashboardBody).dashboard.issueCount, 2);
    for (const issue of issues) {
      assert.equal((await client.request(`/api/issues/${issue.id}`)).status, 200);
    }
  });

  it("moves an issue to another dashboard and keeps its key", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await createDashboard();
    const b = await createDashboard();
    const original = await createIssueIn(a.id);
    const before = (await (await client.request(`/api/issues/${original.id}`)).json()) as {
      issue: { key: string; number: number };
    };

    const move = await client.request(`/api/issues/${original.id}`, {
      method: "PATCH",
      body: JSON.stringify({ dashboardId: b.id }),
    });
    assert.equal(move.status, 200);
    const { issue } = (await move.json()) as {
      issue: { key: string; number: number; dashboard: { id: string; name: string } };
    };
    assert.equal(issue.dashboard.id, b.id);
    assert.equal(issue.dashboard.name, b.name);
    assert.equal(issue.key, before.issue.key, "moving must not change the key");
    assert.equal(issue.number, before.issue.number);

    const reread = (await (await client.request(`/api/issues/${original.id}`)).json()) as {
      issue: { dashboard: { id: string } };
    };
    assert.equal(reread.issue.dashboard.id, b.id);

    const listA = (await (await client.request(`/api/issues?dashboardId=${a.id}`)).json()) as {
      issues: { id: string }[];
    };
    assert.ok(!listA.issues.some((i) => i.id === original.id), "no longer listed in the old dashboard");
    const listB = (await (await client.request(`/api/issues?dashboardId=${b.id}`)).json()) as {
      issues: { id: string }[];
    };
    assert.ok(listB.issues.some((i) => i.id === original.id), "listed in the new dashboard");

    const bad = await client.request(`/api/issues/${original.id}`, {
      method: "PATCH",
      body: JSON.stringify({ dashboardId: "nope" }),
    });
    assert.equal(bad.status, 400);
    const json = (await bad.json()) as { fields?: Record<string, string> };
    assert.ok(json.fields?.dashboardId, "expected fields.dashboardId");
  });

  it("lists only one dashboard's issues, with counts scoped to it", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await createDashboard();
    const b = await createDashboard();
    const todo = await createIssueIn(a.id);
    const done = await createIssueIn(a.id);
    const other = await createIssueIn(b.id);

    // Walk `done` through the workflow to DONE.
    for (const status of ["IN_PROGRESS", "IN_REVIEW", "DONE"]) {
      const step = await client.request(`/api/issues/${done.id}/transition`, {
        method: "POST",
        body: JSON.stringify({ status }),
      });
      assert.equal(step.status, 200, status);
    }

    const response = await client.request(`/api/issues?dashboardId=${a.id}`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      issues: { id: string }[];
      counts: Record<string, number>;
      total: number;
    };
    assert.deepEqual(body.issues.map((i) => i.id).sort(), [todo.id, done.id].sort());
    assert.equal(body.total, 2);
    assert.deepEqual(body.counts, { TODO: 1, IN_PROGRESS: 0, IN_REVIEW: 0, DONE: 1 });

    const all = (await (await client.request("/api/issues")).json()) as { issues: { id: string }[] };
    const ids = new Set(all.issues.map((i) => i.id));
    assert.ok(ids.has(todo.id) && ids.has(other.id), "no parameter means every dashboard");
  });

  it("scopes the list and board pages to the selected dashboard", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await createDashboard();
    const b = await createDashboard();
    const titleA = `${tag()} only-in-A`;
    const titleB = `${tag()} only-in-B`;
    await createIssueIn(a.id, titleA);
    await createIssueIn(b.id, titleB);

    for (const path of ["/", "/board"]) {
      const response = await client.get(`${path}?dashboard=${a.id}`);
      assert.equal(response.status, 200, path);
      const html = await response.text();
      assert.ok(html.includes(titleA), `${path} shows A's issue`);
      assert.ok(!html.includes(titleB), `${path} hides B's issue`);
    }
  });

  it("puts the issue's own dashboard in the issue page URL", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await createDashboard();
    const b = await createDashboard();
    const issue = await createIssueIn(a.id);

    for (const query of ["", `?dashboard=${b.id}`]) {
      const response = await client.request(`/issues/${issue.id}${query}`);
      assert.equal(response.status, 307, `redirects for "${query}"`);
      assert.equal(
        new URL(response.headers.get("location")!, BASE).search,
        `?dashboard=${a.id}`,
        `canonical URL for "${query}"`,
      );
    }

    const canonical = await client.request(`/issues/${issue.id}?dashboard=${a.id}`);
    assert.equal(canonical.status, 200);
  });

  it("offers status and assignee dropdowns on the issue page", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const dashboard = await createDashboard();
    const issue = await createIssueIn(dashboard.id);
    // Move to IN_PROGRESS, whose allowed moves are TODO and IN_REVIEW (not DONE).
    const step = await client.request(`/api/issues/${issue.id}/transition`, {
      method: "POST",
      body: JSON.stringify({ status: "IN_PROGRESS" }),
    });
    assert.equal(step.status, 200);

    const html = await (await client.get(`/issues/${issue.id}?dashboard=${dashboard.id}`)).text();
    const select = (label: string) =>
      html.match(new RegExp(`<select[^>]*aria-label="${label}"[^>]*>([\\s\\S]*?)</select>`))?.[1];

    const status = select("Status");
    assert.ok(status, "expected a Status dropdown");
    const values = [...status.matchAll(/value="([A-Z_]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual(values, ["IN_PROGRESS", "IN_REVIEW", "TODO"], "current status plus allowed moves only");

    const assignee = select("Assignee");
    assert.ok(assignee, "expected an Assignee dropdown");
    assert.match(assignee, /Unassigned/);
  });

  it("404s a page for an unknown dashboard", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const path of ["/", "/board"]) {
      const response = await client.get(`${path}?dashboard=does-not-exist`);
      assert.equal(response.status, 404, path);
    }
  });

  it("serves the dashboards page with names and issue counts", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const dashboard = await createDashboard();
    await createIssueIn(dashboard.id);
    await createIssueIn(dashboard.id);

    const response = await client.get("/dashboards");
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes(dashboard.name), "lists the dashboard");
    // React may split text nodes with <!-- --> comments, so strip them first.
    const text = html.replace(/<!-- -->/g, "");
    assert.match(text, /2 issues/, "shows the issue count");
    assert.match(text, /Move or delete its 2 issues first/, "explains why delete is blocked");
  });

  it("404s when deleting an unknown dashboard", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const response = await client.request("/api/dashboards/does-not-exist", { method: "DELETE" });
    assert.equal(response.status, 404);
  });

  it("refuses anonymous writes with 401", async (t) => {
    if (!reachable) return t.skip("no server");
    for (const [method, path] of [
      ["POST", "/api/dashboards"],
      ["PATCH", "/api/dashboards/whatever"],
      ["DELETE", "/api/dashboards/whatever"],
    ] as const) {
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "DELETE" ? undefined : JSON.stringify({ name: "anon" }),
        redirect: "manual",
      });
      assert.equal(response.status, 401, `${method} ${path}`);
    }
  });
});

describe("issue permissions", () => {
  const admin = createClient();
  const memberA = createClient();
  const memberB = createClient();
  const viewer = createClient();
  let memberAId = "";
  let otherDashboardId = "";

  type IssueBody = { issue: { id: string; title: string; status: string; dashboard: { id: string } } };

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(admin, "E2E Perm Admin", "ADMIN");
    memberAId = await signInAs(memberA, "E2E Perm Member A");
    await signInAs(memberB, "E2E Perm Member B");
    await signInAs(viewer, "E2E Perm Viewer", "VIEWER");
    const { prisma } = await import("@/lib/prisma");
    const other = await prisma.dashboard.create({
      data: { name: `${TEST_DASHBOARD_PREFIX}${process.pid}-perm-${Date.now()}` },
    });
    otherDashboardId = other.id;
  });

  /** An issue reported by `reporterId` (null for none), made through Prisma. */
  async function seedIssue(reporterId: string | null, title = "permission target") {
    const { prisma } = await import("@/lib/prisma");
    const issue = await prisma.issue.create({
      data: { title, dashboardId: testDashboardId, reporterId },
    });
    created.push(issue.id);
    return issue.id;
  }

  async function readIssue(id: string) {
    const response = await admin.request(`/api/issues/${id}`);
    return response.status === 200 ? ((await response.json()) as IssueBody).issue : null;
  }

  async function assertForbidden(response: Response, label: string) {
    assert.equal(response.status, 403, label);
    const body = (await response.json()) as { error: string; reason: string };
    assert.equal(body.error, "Forbidden", label);
    assert.ok(body.reason, `${label}: expected a reason`);
  }

  it("refuses every issue write from a Viewer and changes nothing", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const id = await seedIssue(memberAId, "viewer target");

    await assertForbidden(
      await viewer.request("/api/issues", {
        method: "POST",
        body: JSON.stringify({ dashboardId: testDashboardId, title: "viewer create" }),
      }),
      "POST",
    );
    await assertForbidden(
      await viewer.request(`/api/issues/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: "viewer edit" }),
      }),
      "PATCH",
    );
    await assertForbidden(
      await viewer.request(`/api/issues/${id}/transition`, {
        method: "POST",
        body: JSON.stringify({ status: "IN_PROGRESS" }),
      }),
      "transition",
    );
    await assertForbidden(
      await viewer.request(`/api/issues/${id}`, { method: "DELETE" }),
      "DELETE",
    );

    const after = await readIssue(id);
    assert.ok(after, "the issue must still exist");
    assert.equal(after.title, "viewer target");
    assert.equal(after.status, "TODO");

    const { prisma } = await import("@/lib/prisma");
    assert.equal(await prisma.issue.count({ where: { title: "viewer create" } }), 0);
  });

  it("checks the role before validating the body", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const id = await seedIssue(memberAId);
    await assertForbidden(
      await viewer.request(`/api/issues/${id}`, { method: "PATCH", body: "{}" }),
      "PATCH {}",
    );
    await assertForbidden(
      await viewer.request("/api/issues", { method: "POST", body: "{}" }),
      "POST {}",
    );
  });

  it("lets a Viewer read issues", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const id = await seedIssue(memberAId);
    assert.equal((await viewer.request("/api/issues")).status, 200);
    assert.equal((await viewer.request(`/api/issues/${id}`)).status, 200);
  });

  it("lets a Member edit, assign, move and transition someone else's issue", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const id = await seedIssue(memberAId);

    const patch = await memberB.request(`/api/issues/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "edited by B", assigneeId: memberAId, dashboardId: otherDashboardId }),
    });
    assert.equal(patch.status, 200);
    const patched = ((await patch.json()) as IssueBody).issue;
    assert.equal(patched.title, "edited by B");
    assert.equal(patched.dashboard.id, otherDashboardId);

    const move = await memberB.request(`/api/issues/${id}/transition`, {
      method: "POST",
      body: JSON.stringify({ status: "IN_PROGRESS" }),
    });
    assert.equal(move.status, 200);
  });

  it("lets a Member delete only issues they reported", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const othersIssue = await seedIssue(memberAId, "A's issue");
    const orphan = await seedIssue(null, "no reporter");

    await assertForbidden(
      await memberB.request(`/api/issues/${othersIssue}`, { method: "DELETE" }),
      "B deletes A's issue",
    );
    await assertForbidden(
      await memberB.request(`/api/issues/${orphan}`, { method: "DELETE" }),
      "B deletes an issue with no reporter",
    );
    assert.ok(await readIssue(othersIssue), "A's issue must still exist");
    assert.ok(await readIssue(orphan), "the orphan must still exist");

    const own = await memberA.request(`/api/issues/${othersIssue}`, { method: "DELETE" });
    assert.equal(own.status, 204);
  });

  it("lets an Admin delete any issue", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const othersIssue = await seedIssue(memberAId);
    const orphan = await seedIssue(null);
    assert.equal((await admin.request(`/api/issues/${othersIssue}`, { method: "DELETE" })).status, 204);
    assert.equal((await admin.request(`/api/issues/${orphan}`, { method: "DELETE" })).status, 204);
  });

  it("still returns 401, not 403, without a session", async (t) => {
    if (!reachable) return t.skip("no server");
    const anon = createClient();
    for (const [method, path] of [
      ["POST", "/api/issues"],
      ["PATCH", "/api/issues/whatever"],
      ["POST", "/api/issues/whatever/transition"],
      ["DELETE", "/api/issues/whatever"],
    ] as const) {
      const response = await anon.request(path, {
        method,
        body: method === "DELETE" ? undefined : "{}",
      });
      assert.equal(response.status, 401, `${method} ${path}`);
    }
  });
});

describe("dashboard permissions", () => {
  const member = createClient();
  const viewer = createClient();
  let targetId = "";
  let targetName = "";

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(member, "E2E Dash Member");
    await signInAs(viewer, "E2E Dash Viewer", "VIEWER");
    const { prisma } = await import("@/lib/prisma");
    targetName = `${TEST_DASHBOARD_PREFIX}${process.pid}-dashperm-${Date.now()}`;
    targetId = (await prisma.dashboard.create({ data: { name: targetName } })).id;
  });

  it("refuses dashboard writes from Members and Viewers and changes nothing", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const [label, client] of [["member", member], ["viewer", viewer]] as const) {
      const writes: [string, string, string | undefined][] = [
        ["POST", "/api/dashboards", JSON.stringify({ name: `${targetName}-${label}-new` })],
        ["PATCH", `/api/dashboards/${targetId}`, JSON.stringify({ name: `${targetName}-${label}` })],
        ["DELETE", `/api/dashboards/${targetId}`, undefined],
      ];
      for (const [method, path, body] of writes) {
        const response = await client.request(path, { method, body });
        assert.equal(response.status, 403, `${label} ${method}`);
        const json = (await response.json()) as { error: string; reason: string };
        assert.equal(json.error, "Forbidden");
        assert.equal(json.reason, "Only Admins can manage dashboards");
      }
    }

    const { prisma } = await import("@/lib/prisma");
    const target = await prisma.dashboard.findUnique({ where: { id: targetId } });
    assert.equal(target?.name, targetName, "the dashboard must be unchanged");
    assert.equal(
      await prisma.dashboard.count({ where: { name: { startsWith: `${targetName}-` } } }),
      0,
      "no dashboard may be created",
    );
  });

  it("still lets Members and Viewers list dashboards", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    assert.equal((await viewer.request("/api/dashboards")).status, 200);
    assert.equal((await member.request(`/api/dashboards/${targetId}`)).status, 200);
  });
});

describe("roles on sign-in", () => {
  async function roleOf(id: string) {
    const { prisma } = await import("@/lib/prisma");
    return (await prisma.user.findUnique({ where: { id }, select: { role: true } }))?.role;
  }

  it("makes new users Members and leaves existing users' roles alone", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const fresh = createClient();
    await fresh.devLogin("E2E New User", `${unique()}@example.com`);
    const freshId = (await fresh.session())?.user?.id;
    assert.ok(freshId);
    assert.equal(await roleOf(freshId), "MEMBER", "a new user is a Member");

    const admin = createClient();
    const email = `${unique()}@example.com`;
    await admin.devLogin("E2E Existing Admin", email);
    const adminId = (await admin.session())?.user?.id;
    assert.ok(adminId);
    const { prisma } = await import("@/lib/prisma");
    await prisma.user.update({ where: { id: adminId }, data: { role: "ADMIN" } });
    await createClient().devLogin("E2E Existing Admin", email);
    assert.equal(await roleOf(adminId), "ADMIN", "signing in again keeps the role");
  });
});

describe("changing roles", () => {
  const admin = createClient();
  const member = createClient();
  const viewer = createClient();
  let adminId = "";
  let memberId = "";
  /** Real Admins demoted for the last-Admin tests, restored afterwards. */
  let demoted: string[] = [];

  type UserBody = { user: { id: string; role: string; email: string } };

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    adminId = await signInAs(admin, "E2E Role Admin", "ADMIN");
    memberId = await signInAs(member, "E2E Role Member");
    await signInAs(viewer, "E2E Role Viewer", "VIEWER");
  });

  after(async () => {
    if (!demoted.length) return;
    const { prisma } = await import("@/lib/prisma");
    await prisma.user.updateMany({ where: { id: { in: demoted } }, data: { role: "ADMIN" } });
  });

  const patchRole = (client: Client, id: string, role: unknown) =>
    client.request(`/api/users/${id}`, { method: "PATCH", body: JSON.stringify({ role }) });

  it("lets an Admin change a role, effective on the user's next request", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const target = createClient();
    const targetId = await signInAs(target, "E2E Role Target");

    const response = await patchRole(admin, targetId, "VIEWER");
    assert.equal(response.status, 200);
    const { user } = (await response.json()) as UserBody;
    assert.equal(user.id, targetId);
    assert.equal(user.role, "VIEWER");

    // Same session cookie as before the change: no new sign-in.
    const write = await target.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ dashboardId: testDashboardId, title: "after demotion" }),
    });
    assert.equal(write.status, 403);

    const list = (await (await viewer.request("/api/users")).json()) as {
      users: { id: string; role: string }[];
    };
    assert.equal(list.users.find((u) => u.id === targetId)?.role, "VIEWER", "GET /api/users has role");
  });

  it("validates the role and the user", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const bad = await patchRole(admin, memberId, "OWNER");
    assert.equal(bad.status, 400);
    assert.ok(((await bad.json()) as { fields: Record<string, string> }).fields.role);

    const missing = await patchRole(admin, "does-not-exist", "MEMBER");
    assert.equal(missing.status, 404);
  });

  it("refuses Members and Viewers", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const client of [member, viewer]) {
      const response = await patchRole(client, memberId, "ADMIN");
      assert.equal(response.status, 403);
      assert.equal(((await response.json()) as { reason: string }).reason, "Only Admins can change roles");
    }
    const { prisma } = await import("@/lib/prisma");
    const row = await prisma.user.findUnique({ where: { id: memberId }, select: { role: true } });
    assert.equal(row?.role, "MEMBER");
  });

  it("never demotes the last Admin", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { prisma } = await import("@/lib/prisma");
    const others = await prisma.user.findMany({
      where: { role: "ADMIN", id: { not: adminId } },
      select: { id: true },
    });
    demoted = others.map((user) => user.id);
    await prisma.user.updateMany({ where: { id: { in: demoted } }, data: { role: "MEMBER" } });

    for (const role of ["MEMBER", "VIEWER"]) {
      const response = await patchRole(admin, adminId, role);
      assert.equal(response.status, 409, `self-demotion to ${role}`);
      assert.deepEqual(await response.json(), { error: "At least one Admin is required" });
    }
    assert.equal((await patchRole(admin, adminId, "ADMIN")).status, 200, "a no-op is fine");

    // With a second Admin, demoting one is allowed again.
    assert.equal((await patchRole(admin, memberId, "ADMIN")).status, 200);
    assert.equal((await patchRole(admin, memberId, "MEMBER")).status, 200);
  });

  it("keeps an Admin when two Admins demote each other at once", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    // Runs after "never demotes the last Admin", so the real Admins are still
    // demoted and the test Admin is the only one. Add a second.
    const other = createClient();
    const otherId = await signInAs(other, "E2E Role Rival", "ADMIN");

    const [first, second] = await Promise.all([
      patchRole(admin, otherId, "MEMBER"),
      patchRole(other, adminId, "MEMBER"),
    ]);
    const statuses = [first.status, second.status].sort();
    assert.ok(!(statuses[0] === 200 && statuses[1] === 200), "both demotions must not succeed");
    for (const response of [first, second]) {
      assert.ok([200, 403, 409].includes(response.status), `unexpected ${response.status}`);
    }

    const { prisma } = await import("@/lib/prisma");
    const admins = await prisma.user.count({ where: { role: "ADMIN", id: { in: [adminId, otherId] } } });
    assert.ok(admins >= 1, "at least one Admin must remain");
  });

  it("returns 401 without a session", async (t) => {
    if (!reachable) return t.skip("no server");
    const response = await patchRole(createClient(), "whatever", "ADMIN");
    assert.equal(response.status, 401);
  });
});

describe("role-aware pages", () => {
  const viewer = createClient();
  const memberA = createClient();
  const memberB = createClient();
  let ownIssueId = ""; // reported by Member A

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(viewer, "E2E Page Viewer", "VIEWER");
    const memberAId = await signInAs(memberA, "E2E Page Member A");
    await signInAs(memberB, "E2E Page Member B");
    const { prisma } = await import("@/lib/prisma");
    const issue = await prisma.issue.create({
      data: { title: "page permissions", dashboardId: testDashboardId, reporterId: memberAId },
    });
    ownIssueId = issue.id;
    created.push(issue.id);
  });

  const html = async (client: Client, path: string) => {
    const response = await client.get(path);
    assert.equal(response.status, 200, path);
    return response.text();
  };
  const issuePath = () => `/issues/${ownIssueId}?dashboard=${testDashboardId}`;
  const DELETE_BUTTON = />Delete</;
  const EDIT_BUTTON = />Edit issue</;
  const disabledSelect = (label: string) => new RegExp(`<select[^>]*aria-label="${label}"[^>]*\\sdisabled=""`);
  const anySelect = (label: string) => new RegExp(`<select[^>]*aria-label="${label}"`);

  it("shows a Viewer no write controls", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const list = await html(viewer, `/?dashboard=${testDashboardId}`);
    assert.doesNotMatch(list, /href="\/issues\/new/, "no Create issue link");

    const page = await html(viewer, issuePath());
    assert.doesNotMatch(page, DELETE_BUTTON);
    assert.doesNotMatch(page, EDIT_BUTTON);
    assert.match(page, disabledSelect("Status"));
    assert.match(page, disabledSelect("Assignee"));

    const board = await html(viewer, `/board?dashboard=${testDashboardId}`);
    assert.match(board, /page permissions/, "the board still shows the card");
    assert.doesNotMatch(board, /draggable="true"/);

    assert.equal((await viewer.get("/issues/new")).status, 404);
  });

  it("hides Delete from a Member on someone else's issue", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const page = await html(memberB, issuePath());
    assert.doesNotMatch(page, DELETE_BUTTON);
    assert.match(page, EDIT_BUTTON);
    assert.match(page, anySelect("Status"));
    assert.doesNotMatch(page, disabledSelect("Status"));

    const board = await html(memberB, `/board?dashboard=${testDashboardId}`);
    assert.match(board, /draggable="true"/);
    assert.match(await html(memberB, `/?dashboard=${testDashboardId}`), /href="\/issues\/new/);
  });

  it("shows Delete to the Member who reported the issue", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    assert.match(await html(memberA, issuePath()), DELETE_BUTTON);
  });
});

describe("role-aware dashboards page", () => {
  const admin = createClient();
  const member = createClient();
  const viewer = createClient();

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(admin, "E2E DashPage Admin", "ADMIN");
    await signInAs(member, "E2E DashPage Member");
    await signInAs(viewer, "E2E DashPage Viewer", "VIEWER");
  });

  const html = async (client: Client) => {
    const response = await client.get("/dashboards");
    assert.equal(response.status, 200);
    return response.text();
  };

  it("lists dashboards without management controls for Members and Viewers", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const client of [member, viewer]) {
      const page = await html(client);
      assert.match(page, /href="\/\?dashboard=default-dashboard"/, "the list is still shown");
      assert.doesNotMatch(page, />Create dashboard</);
      assert.doesNotMatch(page, />Rename</);
      assert.doesNotMatch(page, />Delete</);
    }
  });

  it("shows an Admin the create, rename and delete controls", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const page = await html(admin);
    assert.match(page, />Create dashboard</);
    assert.match(page, />Rename</);
    assert.match(page, />Delete</);
  });
});

describe("users page", () => {
  const admin = createClient();
  const member = createClient();
  const viewer = createClient();
  let memberId = "";

  before(async () => {
    if (!reachable || !devLoginAvailable) return;
    await signInAs(admin, "E2E UsersPage Admin", "ADMIN");
    memberId = await signInAs(member, "E2E UsersPage Member");
    await signInAs(viewer, "E2E UsersPage Viewer", "VIEWER");
  });

  it("is a 404, with no nav link, for Members and Viewers", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const client of [member, viewer]) {
      assert.equal((await client.get("/users")).status, 404);
      const home = await (await client.get("/")).text();
      assert.doesNotMatch(home, /href="\/users"/);
    }
  });

  it("lists every user with a role dropdown for an Admin", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const response = await admin.get("/users");
    assert.equal(response.status, 200);
    const page = await response.text();
    assert.match(page, /href="\/users"/, "the nav has a Users link");

    const { prisma } = await import("@/lib/prisma");
    const member = await prisma.user.findUniqueOrThrow({ where: { id: memberId } });
    assert.match(page, new RegExp(member.email.replace(/[.]/g, "\\.")));
    // The member's dropdown, with MEMBER selected.
    const select = new RegExp(
      `<select[^>]*aria-label="Role for ${member.name}"[^>]*>.*?</select>`,
    ).exec(page);
    assert.ok(select, "expected a role dropdown for the member");
    assert.match(select[0], /<option value="MEMBER" selected="">/);
    assert.equal(
      [...page.matchAll(/aria-label="Role for /g)].length,
      await prisma.user.count(),
      "one dropdown per user",
    );
  });
});

type ApiTokenJson = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
};

/** Create a token through the API as `client` and return the full token. */
async function createToken(client: Client, body: Record<string, unknown> = { name: "e2e" }) {
  const response = await client.request("/api/tokens", {
    method: "POST",
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 201);
  const json = (await response.json()) as { apiToken: ApiTokenJson; token: string };
  return json;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function assertAbout(actual: string, expectedMs: number, label: string) {
  const delta = Math.abs(new Date(actual).getTime() - expectedMs);
  assert.ok(delta < 60_000, `${label}: ${actual} is ${delta}ms off`);
}

describe("api tokens", () => {
  const owner = createClient();
  const other = createClient();

  before(async () => {
    if (!canAuth()) return;
    await signInAs(owner, "E2E Token Owner", "VIEWER");
    await signInAs(other, "E2E Token Other", "MEMBER");
  });

  it("creates a token that expires in 30 days by default and stores only its hash", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { apiToken, token } = await createToken(owner, { name: " cli " });
    assert.match(token, /^jiji_[A-Za-z0-9_-]{43}$/);
    assert.equal(apiToken.name, "cli");
    assert.equal(apiToken.prefix, token.slice(0, 9));
    assert.equal(apiToken.lastUsedAt, null);
    assertAbout(apiToken.expiresAt, Date.now() + 30 * DAY_MS, "default expiry");

    const { prisma } = await import("@/lib/prisma");
    const { createHash } = await import("node:crypto");
    const row = await prisma.apiToken.findUniqueOrThrow({ where: { id: apiToken.id } });
    assert.equal(row.tokenHash, createHash("sha256").update(token).digest("hex"));
    assert.ok(!Object.values(row).includes(token), "the token itself is never stored");
  });

  it("honours a chosen expiry", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { apiToken } = await createToken(owner, { name: "week", expiresInDays: 7 });
    assertAbout(apiToken.expiresAt, Date.now() + 7 * DAY_MS, "7-day expiry");
  });

  it("lists your own tokens without the token itself", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { apiToken } = await createToken(owner, { name: "listed" });
    const response = await owner.request("/api/tokens");
    assert.equal(response.status, 200);
    const { apiTokens } = (await response.json()) as { apiTokens: ApiTokenJson[] };
    const listed = apiTokens.find((entry) => entry.id === apiToken.id);
    assert.deepEqual(listed, apiToken);
    assert.ok(apiTokens.every((entry) => !("token" in entry)));

    const others = (await (await other.request("/api/tokens")).json()) as {
      apiTokens: ApiTokenJson[];
    };
    assert.ok(!others.apiTokens.some((entry) => entry.id === apiToken.id), "not in B's list");
  });

  it("validates the name and the expiry", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const [body, field] of [
      [{ name: "" }, "name"],
      [{ name: "a".repeat(81) }, "name"],
      [{ name: "a", expiresInDays: 0 }, "expiresInDays"],
      [{ name: "a", expiresInDays: 14 }, "expiresInDays"],
      [{ name: "a", expiresInDays: 3650 }, "expiresInDays"],
      [{ name: "a", expiresInDays: null }, "expiresInDays"],
    ] as const) {
      const response = await owner.request("/api/tokens", {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
      const json = await response.json();
      assert.ok(json.fields?.[field], `${JSON.stringify(body)} → fields.${field}`);
    }
  });

  it("only lets the owner revoke a token", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { apiToken, token } = await createToken(owner, { name: "revoke me" });
    const { prisma } = await import("@/lib/prisma");

    const foreign = await other.request(`/api/tokens/${apiToken.id}`, { method: "DELETE" });
    assert.equal(foreign.status, 404);
    assert.ok(await prisma.apiToken.findUnique({ where: { id: apiToken.id } }), "still there");
    const stillWorks = await rawInitialize({ authorization: `Bearer ${token}` });
    assert.equal(stillWorks.status, 200, "the token still works after B's attempt");

    const own = await owner.request(`/api/tokens/${apiToken.id}`, { method: "DELETE" });
    assert.equal(own.status, 204);
    assert.equal(await prisma.apiToken.findUnique({ where: { id: apiToken.id } }), null);

    const unknown = await owner.request("/api/tokens/does-not-exist", { method: "DELETE" });
    assert.equal(unknown.status, 404);
  });

  it("refuses a session whose user no longer exists", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const ghost = createClient();
    const ghostId = await signInAs(ghost, "E2E Token Ghost", "MEMBER");
    const { prisma } = await import("@/lib/prisma");
    await prisma.user.delete({ where: { id: ghostId } });
    const response = await ghost.request("/api/tokens", {
      method: "POST",
      body: JSON.stringify({ name: "ghost" }),
    });
    assert.equal(response.status, 401);
  });

  it("refuses anonymous callers", async (t) => {
    if (!reachable) return t.skip("no server");
    for (const [method, path] of [
      ["GET", "/api/tokens"],
      ["POST", "/api/tokens"],
      ["DELETE", "/api/tokens/whatever"],
    ] as const) {
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify({ name: "x" }) : undefined,
        redirect: "manual",
      });
      assert.equal(response.status, 401, `${method} ${path}`);
    }
  });
});

type ToolCall = { isError: boolean; data: unknown; text: string };

/**
 * An MCP client connected to the server with `token`, over the same Streamable
 * HTTP transport Claude Code uses. `call` returns the tool's JSON (or raw text
 * when it isn't JSON) and whether it was an error result.
 */
async function mcp(token: string) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/sdk/client/streamableHttp.js"
  );
  const client = new Client({ name: "jiji-tests", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  openMcpClients.push(client);

  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolCall> {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ type: string; text?: string }>;
    const text = content.map((part) => part.text ?? "").join("");
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // Not JSON: error results are plain messages.
    }
    return { isError: Boolean(result.isError), data, text };
  }

  return { client, call };
}

const openMcpClients: Array<{ close(): Promise<void> }> = [];
after(async () => {
  await Promise.all(openMcpClients.map((client) => client.close().catch(() => {})));
});

/** A raw JSON-RPC `initialize`, for checking what the endpoint does before any MCP happens. */
function rawInitialize(headers: Record<string, string> = {}) {
  return fetch(`${BASE}/api/mcp`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "raw", version: "0" },
      },
    }),
  });
}

async function assertMcpUnauthorized(response: Response, label: string) {
  assert.equal(response.status, 401, label);
  assert.equal(response.headers.get("www-authenticate"), "Bearer", label);
  assert.deepEqual(await response.json(), { error: "Unauthorized" }, label);
}

describe("mcp auth", () => {
  const owner = createClient();
  let ownerId = "";

  before(async () => {
    if (!canAuth()) return;
    ownerId = await signInAs(owner, "E2E MCP Owner", "MEMBER");
  });

  it("refuses requests without a usable token", async (t) => {
    if (!reachable) return t.skip("no server");
    await assertMcpUnauthorized(await rawInitialize(), "no header");
    await assertMcpUnauthorized(
      await rawInitialize({ authorization: "Basic abc" }),
      "Basic scheme",
    );
    await assertMcpUnauthorized(
      await rawInitialize({ authorization: "Bearer jiji_unknown" }),
      "unknown token",
    );
  });

  it("refuses a session cookie on its own", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const response = await owner.request("/api/mcp", {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    await assertMcpUnauthorized(response, "cookie only");
  });

  it("refuses an expired token", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { apiToken, token } = await createToken(owner, { name: "expired" });
    const { prisma } = await import("@/lib/prisma");
    await prisma.apiToken.update({
      where: { id: apiToken.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await assertMcpUnauthorized(
      await rawInitialize({ authorization: `Bearer ${token}` }),
      "expired token",
    );
  });

  it("refuses a revoked token", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { apiToken, token } = await createToken(owner, { name: "revoked" });
    const before = await rawInitialize({ authorization: `Bearer ${token}` });
    assert.equal(before.status, 200, "works before revoking");
    const revoke = await owner.request(`/api/tokens/${apiToken.id}`, { method: "DELETE" });
    assert.equal(revoke.status, 204);
    await assertMcpUnauthorized(
      await rawInitialize({ authorization: `Bearer ${token}` }),
      "revoked token",
    );
  });

  it("connects with a valid token and says who you are", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { apiToken, token } = await createToken(owner, { name: "whoami" });
    const { call } = await mcp(token);
    const me = await call("whoami");
    assert.equal(me.isError, false, me.text);
    const { prisma } = await import("@/lib/prisma");
    const user = await prisma.user.findUniqueOrThrow({ where: { id: ownerId } });
    assert.deepEqual(me.data, { id: ownerId, name: user.name, email: user.email, role: "MEMBER" });

    const row = await prisma.apiToken.findUniqueOrThrow({ where: { id: apiToken.id } });
    assert.ok(row.lastUsedAt, "lastUsedAt is set");
  });

  it("answers GET and DELETE with 405, after checking the token", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { token } = await createToken(owner, { name: "methods" });
    for (const method of ["GET", "DELETE"]) {
      const anonymous = await fetch(`${BASE}/api/mcp`, { method, redirect: "manual" });
      assert.equal(anonymous.status, 401, `${method} without a token`);
      const response = await fetch(`${BASE}/api/mcp`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get("allow"), "POST", method);
    }
  });

  it("doesn't accept a token anywhere but /api/mcp", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { token } = await createToken(owner, { name: "rest" });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const list = await fetch(`${BASE}/api/issues`, { headers, redirect: "manual" });
    assert.equal(list.status, 401, "GET /api/issues");
    const mint = await fetch(`${BASE}/api/tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "x" }),
      redirect: "manual",
    });
    assert.equal(mint.status, 401, "POST /api/tokens");
  });
});

type IssueSummaryJson = {
  key: string;
  id: string;
  title: string;
  status: string;
  priority: string;
  assignee: string | null;
  dashboard: string;
  dueDate: string | null;
  updatedAt: string;
};

describe("mcp read tools", () => {
  const viewer = createClient();
  const member = createClient();
  let viewerId = "";
  let tools: Awaited<ReturnType<typeof mcp>>;
  const issueIds: string[] = [];
  const word = `mcpread${process.pid}`;

  before(async () => {
    if (!canAuth()) return;
    viewerId = await signInAs(viewer, "E2E MCP Viewer", "VIEWER");
    await signInAs(member, "E2E MCP Member", "MEMBER");
    tools = await mcp((await createToken(viewer)).token);

    for (const body of [
      { title: `${word} assigned`, priority: "HIGH", assigneeId: viewerId },
      { title: `${word} unassigned`, priority: "LOW" },
      { title: `${word} third`, priority: "LOW" },
    ]) {
      const response = await member.request("/api/issues", {
        method: "POST",
        body: JSON.stringify({ ...body, dashboardId: testDashboardId }),
      });
      assert.equal(response.status, 201);
      const { issue } = await response.json();
      issueIds.push(issue.id);
      created.push(issue.id);
    }
    // Move the third one along so the status filter has something to find.
    await member.request(`/api/issues/${issueIds[2]}/transition`, {
      method: "POST",
      body: JSON.stringify({ status: "IN_PROGRESS" }),
    });
  });

  it("lists dashboards and users", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const dashboards = await tools.call("list_dashboards");
    assert.equal(dashboards.isError, false, dashboards.text);
    const mine = (dashboards.data as Array<{ id: string; issueCount: number }>).find(
      (dashboard) => dashboard.id === testDashboardId,
    );
    assert.ok(mine, "the test dashboard is listed");
    assert.ok(mine.issueCount >= 3);
    assert.deepEqual(Object.keys(mine).sort(), ["description", "id", "issueCount", "name"]);

    const users = await tools.call("list_users");
    const me = (users.data as Array<{ id: string; role: string }>).find((u) => u.id === viewerId);
    assert.ok(me);
    assert.equal(me.role, "VIEWER");
    assert.deepEqual(Object.keys(me).sort(), ["email", "id", "name", "role"]);
  });

  it("searches issues with each filter", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const search = async (args: Record<string, unknown>) => {
      const result = await tools.call("search_issues", { dashboardId: testDashboardId, ...args });
      assert.equal(result.isError, false, result.text);
      return result.data as { total: number; issues: IssueSummaryJson[] };
    };
    const titles = (result: { issues: IssueSummaryJson[] }) =>
      result.issues.map((issue) => issue.title).sort();

    assert.deepEqual(titles(await search({ q: word })), [
      `${word} assigned`,
      `${word} third`,
      `${word} unassigned`,
    ]);
    assert.deepEqual(titles(await search({ q: word, priority: "HIGH" })), [`${word} assigned`]);
    assert.deepEqual(titles(await search({ q: word, status: "IN_PROGRESS" })), [`${word} third`]);
    assert.deepEqual(titles(await search({ q: word, assignee: "me" })), [`${word} assigned`]);
    assert.deepEqual(titles(await search({ q: word, assignee: "none" })), [
      `${word} third`,
      `${word} unassigned`,
    ]);

    const limited = await search({ q: word, limit: 1 });
    assert.equal(limited.issues.length, 1);
    assert.equal(limited.total, 3);
    assert.deepEqual(Object.keys(limited.issues[0]!).sort(), [
      "assignee",
      "blocked",
      "dashboard",
      "dueDate",
      "id",
      "key",
      "priority",
      "status",
      "title",
      "updatedAt",
    ]);
  });

  it("gets an issue by key or by id", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const byId = await tools.call("get_issue", { issue: issueIds[0] });
    assert.equal(byId.isError, false, byId.text);
    const issue = byId.data as { id: string; key: string; title: string };
    assert.equal(issue.id, issueIds[0]);

    const byKey = await tools.call("get_issue", { issue: issue.key.toLowerCase() });
    assert.deepEqual(byKey.data, byId.data);

    const missing = await tools.call("get_issue", { issue: "JIJI-999999" });
    assert.equal(missing.isError, true);
    assert.equal(missing.text, "Issue JIJI-999999 not found");
  });
});

describe("api tokens page", () => {
  it("lists your tokens with their expiry, never the token itself", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const viewer = createClient();
    await signInAs(viewer, "E2E Tokens Page", "VIEWER");
    const live = await createToken(viewer, { name: "e2e live token" });
    const old = await createToken(viewer, { name: "e2e old token" });
    const { prisma } = await import("@/lib/prisma");
    await prisma.apiToken.update({
      where: { id: old.apiToken.id },
      data: { expiresAt: new Date(Date.now() - DAY_MS) },
    });

    const response = await viewer.request("/settings/tokens");
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes("e2e live token") && html.includes(live.apiToken.prefix));
    assert.ok(html.includes("e2e old token"));
    assert.match(html, />Expired</, "the expired token is marked");
    assert.ok(!html.includes(live.token) && !html.includes(old.token), "no full tokens");
  });

  it("links to the page from the user menu for every role", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const role of ["VIEWER", "MEMBER", "ADMIN"] as const) {
      const client = createClient();
      await signInAs(client, `E2E Menu ${role}`, role);
      const html = await (await client.request("/dashboards")).text();
      assert.match(html, /href="\/settings\/tokens"/, role);
    }
  });

  it("sends anonymous visitors to the login page", async (t) => {
    if (!reachable) return t.skip("no server");
    const response = await fetch(`${BASE}/settings/tokens`, { redirect: "manual" });
    assert.equal(response.status, 307);
    assert.match(response.headers.get("location") ?? "", /\/login/);
  });
});

describe("security hardening", () => {
  it("lists users with only their public fields", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const client = createClient();
    await signInAs(client, "E2E Users Fields", "VIEWER");
    const response = await client.request("/api/users");
    assert.equal(response.status, 200);
    const { users } = (await response.json()) as { users: Record<string, unknown>[] };
    assert.ok(users.length > 0);
    for (const user of users) {
      assert.deepEqual(
        Object.keys(user).sort(),
        ["color", "email", "id", "image", "name", "role"],
        String(user.id),
      );
    }
  });

  it("doesn't run the image optimizer", async (t) => {
    if (!reachable) return t.skip("no server");
    for (const url of ["/favicon.ico", "/next.svg"]) {
      const response = await fetch(
        `${BASE}/_next/image?url=${encodeURIComponent(url)}&w=64&q=75`,
        { redirect: "manual" },
      );
      assert.notEqual(response.status, 200, url);
    }
  });

  it("doesn't serve the unused template SVGs", async (t) => {
    if (!reachable) return t.skip("no server");
    for (const file of ["file", "globe", "next", "vercel", "window"]) {
      const response = await fetch(`${BASE}/${file}.svg`, { redirect: "manual" });
      assert.notEqual(response.status, 200, `${file}.svg`);
    }
  });

  it("sends security headers and no X-Powered-By", async (t) => {
    if (!reachable) return t.skip("no server");
    for (const path of ["/login", "/api/auth/session"]) {
      const response = await fetch(`${BASE}${path}`, { redirect: "manual" });
      const header = (name: string) => response.headers.get(name);
      assert.equal(header("x-powered-by"), null, path);
      assert.equal(header("x-frame-options"), "DENY", path);
      assert.equal(header("content-security-policy"), "frame-ancestors 'none'", path);
      assert.equal(header("x-content-type-options"), "nosniff", path);
      assert.equal(header("referrer-policy"), "strict-origin-when-cross-origin", path);
      assert.match(header("permissions-policy") ?? "", /camera=\(\)/, path);
    }
  });
});

type IssueRef = { id: string; key: string };

/** An issue created through the API by `client`, cleaned up after the run. */
async function newIssue(client: Client, title: string): Promise<IssueRef> {
  const response = await client.request("/api/issues", {
    method: "POST",
    body: JSON.stringify({ title, dashboardId: testDashboardId }),
  });
  assert.equal(response.status, 201, `create ${title}`);
  const { issue } = await response.json();
  created.push(issue.id);
  return { id: issue.id, key: issue.key };
}

/** POST /api/issues/{id}/links as `client`. */
function linkIssue(client: Client, issueId: string, body: Record<string, unknown>) {
  return client.request(`/api/issues/${issueId}/links`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

async function linkCount(...ids: string[]) {
  const { prisma } = await import("@/lib/prisma");
  return prisma.issueLink.count({
    where: { OR: [{ sourceId: { in: ids } }, { targetId: { in: ids } }] },
  });
}

describe("issue links: create", () => {
  const member = createClient();
  const viewer = createClient();

  before(async () => {
    if (!canAuth()) return;
    await signInAs(member, "E2E Linker", "MEMBER");
    await signInAs(viewer, "E2E Link Viewer", "VIEWER");
  });

  it("creates each link type, by key or by id", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E link A");
    const b = await newIssue(member, "E2E link B");
    const c = await newIssue(member, "E2E link C");

    const blocks = await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key });
    assert.equal(blocks.status, 201);
    const { link } = await blocks.json();
    assert.equal(link.type, "BLOCKS");
    assert.equal(link.source.key, a.key);
    assert.equal(link.target.key, b.key);
    assert.deepEqual(Object.keys(link.target).sort(), ["id", "key", "status", "title"]);

    const blockedBy = await linkIssue(member, c.id, { type: "BLOCKED_BY", issue: a.id });
    assert.equal(blockedBy.status, 201);
    const reversed = (await blockedBy.json()).link;
    assert.equal(reversed.type, "BLOCKS");
    assert.equal(reversed.source.key, a.key, "BLOCKED_BY stores the other issue as the blocker");
    assert.equal(reversed.target.key, c.key);

    const relates = await linkIssue(member, b.id, { type: "RELATES_TO", issue: c.key });
    assert.equal(relates.status, 201);
    assert.equal((await relates.json()).link.type, "RELATES_TO");
  });

  it("rejects bad input without creating anything", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E link bad input");
    for (const [body, field, message] of [
      [{ type: "BLOCKS", issue: a.key }, "issue", "An issue can't link to itself"],
      [{ type: "BLOCKS", issue: "JIJI-999999" }, "issue", "Issue JIJI-999999 not found"],
      [{ type: "BLOCKS" }, "issue", "Issue is required"],
      [{ type: "DUPLICATES", issue: "JIJI-1" }, "type", undefined],
    ] as const) {
      const response = await linkIssue(member, a.id, body);
      assert.equal(response.status, 400, JSON.stringify(body));
      const json = await response.json();
      assert.ok(json.fields?.[field], `${JSON.stringify(body)} → fields.${field}`);
      if (message) assert.equal(json.fields[field], message);
    }
    assert.equal(await linkCount(a.id), 0);

    const missing = await linkIssue(member, "does-not-exist", { type: "BLOCKS", issue: a.key });
    assert.equal(missing.status, 404);
  });

  it("refuses duplicates and loops", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E loop A");
    const b = await newIssue(member, "E2E loop B");
    const c = await newIssue(member, "E2E loop C");
    assert.equal((await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key })).status, 201);

    const again = await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key });
    assert.equal(again.status, 409);
    assert.equal((await again.json()).error, "Those issues are already linked");

    const reverse = await linkIssue(member, b.id, { type: "BLOCKS", issue: a.key });
    assert.equal(reverse.status, 409);
    const reverseJson = await reverse.json();
    assert.equal(reverseJson.error, `That would make a loop: ${a.key} already blocks ${b.key}`);
    assert.deepEqual(reverseJson.path, [a.key, b.key]);

    assert.equal((await linkIssue(member, b.id, { type: "BLOCKS", issue: c.key })).status, 201);
    const chain = await linkIssue(member, c.id, { type: "BLOCKS", issue: a.key });
    assert.equal(chain.status, 409);
    assert.deepEqual((await chain.json()).path, [a.key, b.key, c.key]);

    assert.equal((await linkIssue(member, a.id, { type: "RELATES_TO", issue: c.key })).status, 201);
    const relatesBack = await linkIssue(member, c.id, { type: "RELATES_TO", issue: a.key });
    assert.equal(relatesBack.status, 409);
    assert.equal((await relatesBack.json()).error, "Those issues are already linked");
    assert.equal(await linkCount(a.id, b.id, c.id), 3);
  });

  it("refuses Viewers and anonymous callers", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E link perms A");
    const b = await newIssue(member, "E2E link perms B");
    const refused = await linkIssue(viewer, a.id, { type: "BLOCKS", issue: b.key });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).reason, "Viewers can't edit issues");
    const anonymous = await fetch(`${BASE}/api/issues/${a.id}/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "BLOCKS", issue: b.key }),
      redirect: "manual",
    });
    assert.equal(anonymous.status, 401);
    assert.equal(await linkCount(a.id, b.id), 0);
  });
});

describe("issue links: remove", () => {
  const member = createClient();
  const viewer = createClient();

  before(async () => {
    if (!canAuth()) return;
    await signInAs(member, "E2E Unlinker", "MEMBER");
    await signInAs(viewer, "E2E Unlink Viewer", "VIEWER");
  });

  async function linkBetween(a: IssueRef, b: IssueRef) {
    const response = await linkIssue(member, a.id, { type: "RELATES_TO", issue: b.key });
    assert.equal(response.status, 201);
    return (await response.json()).link.id as string;
  }

  function unlink(client: Client, issueId: string, linkId: string) {
    return client.request(`/api/issues/${issueId}/links/${linkId}`, { method: "DELETE" });
  }

  it("removes a link from either end", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E unlink A");
    const b = await newIssue(member, "E2E unlink B");
    const fromA = await linkBetween(a, b);
    assert.equal((await unlink(member, a.id, fromA)).status, 204);
    assert.equal(await linkCount(a.id, b.id), 0);

    const fromB = await linkBetween(a, b);
    assert.equal((await unlink(member, b.id, fromB)).status, 204);
    assert.equal(await linkCount(a.id, b.id), 0);
  });

  it("only removes a link through an issue it involves", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E unlink scope A");
    const b = await newIssue(member, "E2E unlink scope B");
    const c = await newIssue(member, "E2E unlink scope C");
    const linkId = await linkBetween(a, b);

    const wrongIssue = await unlink(member, c.id, linkId);
    assert.equal(wrongIssue.status, 404);
    assert.equal((await wrongIssue.json()).error, "Link not found");
    assert.equal(await linkCount(a.id, b.id), 1);

    assert.equal((await unlink(member, a.id, "does-not-exist")).status, 404);
  });

  it("refuses Viewers and anonymous callers", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E unlink perms A");
    const b = await newIssue(member, "E2E unlink perms B");
    const linkId = await linkBetween(a, b);
    const refused = await unlink(viewer, a.id, linkId);
    assert.equal(refused.status, 403);
    const anonymous = await fetch(`${BASE}/api/issues/${a.id}/links/${linkId}`, {
      method: "DELETE",
      redirect: "manual",
    });
    assert.equal(anonymous.status, 401);
    assert.equal(await linkCount(a.id, b.id), 1);
  });
});

type LinkEntryJson = { linkId: string; id: string; key: string; title: string; status: string };
type LinksJson = { blocks: LinkEntryJson[]; blockedBy: LinkEntryJson[]; relatesTo: LinkEntryJson[] };

/** Move an issue through the workflow, one legal step at a time. */
async function stepTo(client: Client, issueId: string, ...statuses: string[]) {
  for (const status of statuses) {
    const response = await client.request(`/api/issues/${issueId}/transition`, {
      method: "POST",
      body: JSON.stringify({ status }),
    });
    assert.equal(response.status, 200, `${issueId} → ${status}`);
  }
}

describe("issue links: reading", () => {
  const member = createClient();

  before(async () => {
    if (!canAuth()) return;
    await signInAs(member, "E2E Link Reader", "MEMBER");
  });

  async function getIssue(id: string) {
    const response = await member.request(`/api/issues/${id}`);
    assert.equal(response.status, 200);
    return (await response.json()).issue as { blocked: boolean; links: LinksJson };
  }

  it("shows each link on both issues", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E read A");
    const b = await newIssue(member, "E2E read B");
    const c = await newIssue(member, "E2E read C");
    await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key });
    await linkIssue(member, a.id, { type: "RELATES_TO", issue: c.key });

    const onA = await getIssue(a.id);
    assert.deepEqual(onA.links.blocks.map((entry) => entry.key), [b.key]);
    assert.deepEqual(onA.links.relatesTo.map((entry) => entry.key), [c.key]);
    assert.deepEqual(onA.links.blockedBy, []);
    assert.deepEqual(Object.keys(onA.links.blocks[0]!).sort(), [
      "id",
      "key",
      "linkId",
      "status",
      "title",
    ]);

    assert.deepEqual((await getIssue(b.id)).links.blockedBy.map((entry) => entry.key), [a.key]);
    assert.deepEqual((await getIssue(c.id)).links.relatesTo.map((entry) => entry.key), [a.key]);
  });

  it("flags an issue as blocked until its blockers are done", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E blocker");
    const b = await newIssue(member, "E2E blocked");
    await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key });

    assert.equal((await getIssue(b.id)).blocked, true);
    const list = await member.request(`/api/issues?dashboardId=${testDashboardId}`);
    const listed = ((await list.json()).issues as Array<{ id: string; blocked: boolean }>).find(
      (issue) => issue.id === b.id,
    );
    assert.equal(listed?.blocked, true, "blocked in the list too");
    assert.equal((await getIssue(a.id)).blocked, false, "the blocker itself isn't blocked");

    await stepTo(member, a.id, "IN_PROGRESS", "IN_REVIEW", "DONE");
    assert.equal((await getIssue(b.id)).blocked, false, "unblocked once the blocker is done");
  });

  it("drops a deleted issue's links", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E keeps");
    const c = await newIssue(member, "E2E deleted");
    await linkIssue(member, a.id, { type: "RELATES_TO", issue: c.key });
    const deleted = await member.request(`/api/issues/${c.id}`, { method: "DELETE" });
    assert.equal(deleted.status, 204);
    assert.deepEqual((await getIssue(a.id)).links.relatesTo, []);
  });
});

describe("issue links: blocking", () => {
  const member = createClient();

  before(async () => {
    if (!canAuth()) return;
    await signInAs(member, "E2E Blocked Worker", "MEMBER");
  });

  async function statusOf(id: string) {
    return (await (await member.request(`/api/issues/${id}`)).json()).issue.status as string;
  }

  it("won't finish an issue while its blocker is open", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E gate blocker");
    const b = await newIssue(member, "E2E gate blocked");
    await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key });
    await stepTo(member, a.id, "IN_PROGRESS", "IN_REVIEW");
    await stepTo(member, b.id, "IN_PROGRESS", "IN_REVIEW");

    const viaTransition = await member.request(`/api/issues/${b.id}/transition`, {
      method: "POST",
      body: JSON.stringify({ status: "DONE" }),
    });
    assert.equal(viaTransition.status, 409);
    assert.deepEqual(await viaTransition.json(), {
      error: `${b.key} is blocked by ${a.key} (In Review)`,
      blockedBy: [a.key],
    });

    const viaPatch = await member.request(`/api/issues/${b.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "DONE" }),
    });
    assert.equal(viaPatch.status, 409);
    assert.equal((await viaPatch.json()).error, `${b.key} is blocked by ${a.key} (In Review)`);
    assert.equal(await statusOf(b.id), "IN_REVIEW");

    await stepTo(member, a.id, "DONE");
    await stepTo(member, b.id, "DONE");
    assert.equal(await statusOf(b.id), "DONE");
  });

  it("names every open blocker", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E two blockers A");
    const c = await newIssue(member, "E2E two blockers C");
    const b = await newIssue(member, "E2E two blockers B");
    await linkIssue(member, b.id, { type: "BLOCKED_BY", issue: a.key });
    await linkIssue(member, b.id, { type: "BLOCKED_BY", issue: c.key });
    await stepTo(member, b.id, "IN_PROGRESS", "IN_REVIEW");
    const response = await member.request(`/api/issues/${b.id}/transition`, {
      method: "POST",
      body: JSON.stringify({ status: "DONE" }),
    });
    assert.equal(response.status, 409);
    assert.equal(
      (await response.json()).error,
      `${b.key} is blocked by ${a.key} (To Do) and ${c.key} (To Do)`,
    );
  });

  it("still reports an illegal jump as a workflow error first", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E jump blocker");
    const b = await newIssue(member, "E2E jump blocked");
    await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key });
    const response = await member.request(`/api/issues/${b.id}/transition`, {
      method: "POST",
      body: JSON.stringify({ status: "DONE" }),
    });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /cannot move straight to/);
  });
});

describe("mcp issue links", () => {
  const member = createClient();
  const viewer = createClient();
  let asMember: Awaited<ReturnType<typeof mcp>>;
  let asViewer: Awaited<ReturnType<typeof mcp>>;

  before(async () => {
    if (!canAuth()) return;
    await signInAs(member, "E2E MCP Linker", "MEMBER");
    await signInAs(viewer, "E2E MCP Link Viewer", "VIEWER");
    asMember = await mcp((await createToken(member)).token);
    asViewer = await mcp((await createToken(viewer)).token);
  });

  it("links, shows, enforces and unlinks", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E mcp link A");
    const b = await newIssue(member, "E2E mcp link B");

    const linked = await asMember.call("link_issues", {
      issue: a.key,
      type: "BLOCKS",
      target: b.key,
    });
    assert.equal(linked.isError, false, linked.text);
    assert.equal((linked.data as { type: string }).type, "BLOCKS");

    const got = await asMember.call("get_issue", { issue: b.key });
    const links = (got.data as { links: LinksJson }).links;
    assert.deepEqual(links.blockedBy.map((entry) => entry.key), [a.key]);

    const found = await asMember.call("search_issues", { q: "E2E mcp link B" });
    const summary = (found.data as { issues: Array<{ key: string; blocked: boolean }> }).issues.find(
      (issue) => issue.key === b.key,
    );
    assert.equal(summary?.blocked, true);

    await stepTo(member, b.id, "IN_PROGRESS", "IN_REVIEW");
    const finish = await asMember.call("transition_issue", { issue: b.key, status: "DONE" });
    assert.equal(finish.isError, true);
    assert.equal(finish.text, `${b.key} is blocked by ${a.key} (To Do)`);

    const unlinked = await asMember.call("unlink_issues", { issue: b.key, target: a.key });
    assert.equal(unlinked.isError, false, unlinked.text);
    assert.deepEqual(unlinked.data, { removed: 1 });

    const again = await asMember.call("unlink_issues", { issue: b.key, target: a.key });
    assert.equal(again.isError, true);
    assert.equal(again.text, `${b.key} and ${a.key} aren't linked`);
  });

  it("gives the REST messages for bad links", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E mcp bad link");
    const self = await asMember.call("link_issues", { issue: a.key, type: "BLOCKS", target: a.key });
    assert.equal(self.text, "Validation failed: issue: An issue can't link to itself");
    const unknown = await asMember.call("link_issues", {
      issue: a.key,
      type: "RELATES_TO",
      target: "JIJI-999999",
    });
    assert.equal(unknown.text, "Validation failed: issue: Issue JIJI-999999 not found");
  });

  it("refuses a Viewer", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E mcp viewer link A");
    const b = await newIssue(member, "E2E mcp viewer link B");
    for (const [name, args] of [
      ["link_issues", { issue: a.key, type: "BLOCKS", target: b.key }],
      ["unlink_issues", { issue: a.key, target: b.key }],
    ] as const) {
      const result = await asViewer.call(name, args);
      assert.equal(result.isError, true, name);
      assert.equal(result.text, "Forbidden: Viewers can't edit issues", name);
    }
  });
});

describe("issue links page", () => {
  const member = createClient();
  const viewer = createClient();
  let a: IssueRef;
  let b: IssueRef;
  let c: IssueRef;

  before(async () => {
    if (!canAuth()) return;
    await signInAs(member, "E2E Links Page", "MEMBER");
    await signInAs(viewer, "E2E Links Page Viewer", "VIEWER");
    a = await newIssue(member, "E2E page blocker");
    b = await newIssue(member, "E2E page blocked");
    c = await newIssue(member, "E2E page related");
    await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key });
    await linkIssue(member, a.id, { type: "RELATES_TO", issue: c.key });
  });

  async function pageHtml(client: Client, issue: IssueRef) {
    const response = await client.request(
      `/issues/${issue.id}?dashboard=${encodeURIComponent(testDashboardId)}`,
    );
    assert.equal(response.status, 200);
    return response.text();
  }

  it("lets a Member see, add and remove links", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const html = await pageHtml(member, b);
    assert.ok(html.includes("Is blocked by"), "the blocked-by group");
    assert.ok(html.includes(a.key) && html.includes("E2E page blocker"), "the blocker");
    assert.ok(html.includes('aria-label="Link type"'), "the add form");
    assert.ok(html.includes(`aria-label="Remove link to ${a.key}"`), "a remove button");
  });

  it("shows a Viewer the links without the controls", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const html = await pageHtml(viewer, b);
    assert.ok(html.includes("Is blocked by") && html.includes(a.key));
    assert.ok(!html.includes('aria-label="Link type"'), "no add form");
    assert.ok(!html.includes("Remove link to"), "no remove buttons");
  });

  it("shows outgoing and related links on the blocker", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const html = await pageHtml(member, a);
    assert.ok(html.includes(">Blocks<"), "the blocks group");
    assert.ok(html.includes(b.key), "the blocked issue");
    assert.ok(html.includes("Relates to") && html.includes(c.key), "the related issue");
  });
});

describe("blocked badge", () => {
  const member = createClient();

  before(async () => {
    if (!canAuth()) return;
    await signInAs(member, "E2E Badge Watcher", "MEMBER");
  });

  it("marks a blocked issue on the board and the list until it's unblocked", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const a = await newIssue(member, "E2E badge blocker");
    const b = await newIssue(member, "E2E badge blocked");
    await linkIssue(member, a.id, { type: "BLOCKS", issue: b.key });
    const scope = `dashboard=${encodeURIComponent(testDashboardId)}`;
    const badge = `data-blocked="${b.key}"`;

    for (const path of [`/board?${scope}`, `/?${scope}`]) {
      const html = await (await member.request(path)).text();
      assert.ok(html.includes(badge), `${path} shows the badge`);
      assert.ok(!html.includes(`data-blocked="${a.key}"`), `${path}: the blocker isn't blocked`);
    }

    await stepTo(member, a.id, "IN_PROGRESS", "IN_REVIEW", "DONE");
    for (const path of [`/board?${scope}`, `/?${scope}`]) {
      const html = await (await member.request(path)).text();
      assert.ok(!html.includes(badge), `${path} drops the badge`);
    }
  });
});

// Registered last so it runs after every other cleanup: an open Prisma pool
// connection would otherwise keep the test process alive for minutes.
after(async () => {
  const { prisma } = await import("@/lib/prisma");
  await prisma.$disconnect();
});

describe("mcp write tools", () => {
  const member = createClient();
  const otherMember = createClient();
  const viewer = createClient();
  const admin = createClient();
  let memberId = "";
  let asMember: Awaited<ReturnType<typeof mcp>>;
  let asViewer: Awaited<ReturnType<typeof mcp>>;
  let asAdmin: Awaited<ReturnType<typeof mcp>>;

  type IssueJson = { id: string; key: string; title: string; status: string; priority: string };

  async function createViaMcp(title: string, extra: Record<string, unknown> = {}) {
    const result = await asMember.call("create_issue", {
      dashboardId: testDashboardId,
      title,
      ...extra,
    });
    assert.equal(result.isError, false, result.text);
    const issue = result.data as IssueJson;
    created.push(issue.id);
    return issue;
  }

  /** An issue reported by `otherMember`, made through REST. */
  async function someoneElsesIssue(title: string) {
    const response = await otherMember.request("/api/issues", {
      method: "POST",
      body: JSON.stringify({ title, dashboardId: testDashboardId }),
    });
    assert.equal(response.status, 201);
    const { issue } = await response.json();
    created.push(issue.id);
    return issue as IssueJson;
  }

  async function restIssue(id: string) {
    const response = await member.request(`/api/issues/${id}`);
    return response.status === 404 ? null : ((await response.json()).issue as IssueJson);
  }

  before(async () => {
    if (!canAuth()) return;
    memberId = await signInAs(member, "E2E MCP Writer", "MEMBER");
    await signInAs(otherMember, "E2E MCP Other", "MEMBER");
    await signInAs(viewer, "E2E MCP Read Only", "VIEWER");
    await signInAs(admin, "E2E MCP Admin", "ADMIN");
    asMember = await mcp((await createToken(member)).token);
    asViewer = await mcp((await createToken(viewer)).token);
    asAdmin = await mcp((await createToken(admin)).token);
  });

  it("lists exactly the eleven tools, with hints and no status on update_issue", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const { tools } = await asMember.client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "create_issue",
      "delete_issue",
      "get_issue",
      "link_issues",
      "list_dashboards",
      "list_users",
      "search_issues",
      "transition_issue",
      "unlink_issues",
      "update_issue",
      "whoami",
    ]);
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    for (const name of ["whoami", "list_dashboards", "list_users", "search_issues", "get_issue"]) {
      assert.equal(byName[name]!.annotations?.readOnlyHint, true, name);
    }
    assert.equal(byName.delete_issue!.annotations?.destructiveHint, true);
    assert.equal(byName.unlink_issues!.annotations?.destructiveHint, true);
    const updateProps = Object.keys(byName.update_issue!.inputSchema.properties ?? {});
    assert.ok(!updateProps.includes("status"), "update_issue has no status");
  });

  it("lets a Member create, update and transition issues", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const issue = await createViaMcp("E2E MCP created");
    const full = (await asMember.call("get_issue", { issue: issue.key })).data as {
      reporter: { id: string };
    };
    assert.equal(full.reporter.id, memberId, "the token owner is the reporter");

    const updated = await asMember.call("update_issue", {
      issue: issue.key,
      title: "E2E MCP renamed",
      priority: "HIGHEST",
    });
    assert.equal(updated.isError, false, updated.text);
    assert.equal((updated.data as IssueJson).title, "E2E MCP renamed");
    assert.equal((updated.data as IssueJson).priority, "HIGHEST");

    const empty = await asMember.call("update_issue", { issue: issue.key });
    assert.equal(empty.isError, true);
    assert.match(empty.text, /Provide at least one field to update/);

    const moved = await asMember.call("transition_issue", {
      issue: issue.id,
      status: "IN_PROGRESS",
    });
    assert.equal(moved.isError, false, moved.text);
    assert.equal((moved.data as IssueJson).status, "IN_PROGRESS");
  });

  it("refuses to skip workflow steps", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const issue = await createViaMcp("E2E MCP workflow");
    const result = await asMember.call("transition_issue", { issue: issue.key, status: "DONE" });
    assert.equal(result.isError, true);
    assert.equal(result.text, "To Do cannot move straight to Done (allowed: IN_PROGRESS)");
    assert.equal((await restIssue(issue.id))!.status, "TODO");
  });

  it("gives the REST API's validation messages", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    for (const [args, pattern] of [
      [{ title: "" }, /Validation failed: title: Title is required/],
      [{ title: "x", dashboardId: "nope" }, /Dashboard not found/i],
      [{ title: "x", assigneeId: "nobody" }, /Validation failed: assigneeId: /],
      [{ title: "x", dueDate: "tomorrow" }, /Validation failed: dueDate: Expected YYYY-MM-DD/],
    ] as const) {
      const result = await asMember.call("create_issue", { dashboardId: testDashboardId, ...args });
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(result.text, pattern, JSON.stringify(args));
    }
  });

  it("refuses every write from a Viewer", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const issue = await createViaMcp("E2E MCP viewer target");
    for (const [name, args, reason] of [
      ["create_issue", { dashboardId: testDashboardId, title: "nope" }, "Viewers can't create issues"],
      ["update_issue", { issue: issue.key, title: "nope" }, "Viewers can't edit issues"],
      ["transition_issue", { issue: issue.key, status: "IN_PROGRESS" }, "Viewers can't edit issues"],
      ["delete_issue", { issue: issue.key }, "Viewers can't edit issues"],
    ] as const) {
      const result = await asViewer.call(name, args);
      assert.equal(result.isError, true, name);
      assert.equal(result.text, `Forbidden: ${reason}`, name);
    }
    const after = await restIssue(issue.id);
    assert.equal(after?.title, "E2E MCP viewer target");
    assert.equal(after?.status, "TODO");
  });

  it("lets Members delete only issues they reported, and Admins any", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const own = await createViaMcp("E2E MCP mine");
    const deleted = await asMember.call("delete_issue", { issue: own.key });
    assert.equal(deleted.isError, false, deleted.text);
    assert.deepEqual(deleted.data, { deleted: own.key });
    assert.equal(await restIssue(own.id), null);

    const theirs = await someoneElsesIssue("E2E MCP theirs");
    const refused = await asMember.call("delete_issue", { issue: theirs.key });
    assert.equal(refused.isError, true);
    assert.equal(refused.text, "Forbidden: Members can only delete issues they reported");
    assert.ok(await restIssue(theirs.id), "still there");

    const byAdmin = await asAdmin.call("delete_issue", { issue: theirs.id });
    assert.equal(byAdmin.isError, false, byAdmin.text);
    assert.equal(await restIssue(theirs.id), null);

    const missing = await asMember.call("delete_issue", { issue: "JIJI-999999" });
    assert.equal(missing.text, "Issue JIJI-999999 not found");
  });

  it("applies a role change to an existing token on its next call", async (t) => {
    if (!canAuth()) return t.skip("no dev-login provider");
    const demoted = createClient();
    const demotedId = await signInAs(demoted, "E2E MCP Demoted", "MEMBER");
    const tools = await mcp((await createToken(demoted)).token);
    const made = await tools.call("create_issue", { dashboardId: testDashboardId, title: "E2E MCP before demotion" });
    assert.equal(made.isError, false, made.text);
    created.push((made.data as IssueJson).id);

    const response = await admin.request(`/api/users/${demotedId}`, {
      method: "PATCH",
      body: JSON.stringify({ role: "VIEWER" }),
    });
    assert.equal(response.status, 200);

    const after = await tools.call("update_issue", {
      issue: (made.data as IssueJson).key,
      title: "nope",
    });
    assert.equal(after.isError, true);
    assert.equal(after.text, "Forbidden: Viewers can't edit issues");
  });
});
