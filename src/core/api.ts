import {
  isStaff,
  userFromAuth,
  type AssignInput,
  type AuditEntry,
  type AuthLoginRequest,
  type AuthRegisterRequest,
  type AuthTokenResponse,
  type AuthUserResponse,
  type Claim,
  type NewClaim,
  type Policy,
  type ReviewDecision,
  type ReviewInput,
  type Session,
  type User,
} from './models';
import { endSession, getSession } from './session';
import { settings } from './settings';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Per-field validation messages, e.g. { password: "size must be between 8 and 72" }. */
    readonly fieldErrors: Record<string, string> = {},
  ) {
    super(message);
  }
}

/**
 * Everything the UI needs from the backend. What each call returns depends on the signed-in user:
 * customers only get their own policies and claims, staff get everything.
 */
export interface Api {
  login(email: string, password: string): Promise<Session>;
  /** Creates a customer account. Sign in afterwards with login(). */
  register(email: string, password: string): Promise<void>;

  listPolicies(): Promise<Policy[]>;
  listClaims(): Promise<Claim[]>;
  getClaim(id: string): Promise<Claim>;
  /** `claim.documents` are the file names; `files` are uploaded to DocumentService (real backend). */
  submitClaim(claim: NewClaim, files?: File[]): Promise<Claim>;
  addDocuments(claimId: string, files: File[]): Promise<Claim>;

  /** Staff only. */
  listStaff(): Promise<User[]>;
  /** Manager only. */
  assignReview(claimId: string, input: AssignInput): Promise<Claim>;
  /** Assigned employee or manager. */
  submitReview(claimId: string, input: ReviewInput): Promise<Claim>;
  /** Manager only: every history entry of every claim, newest first. */
  listHistory(): Promise<AuditEntry[]>;
}

// ReviewService and DocumentService shapes, as the services send them. The UI only uses Claim.

/** One review task (GET /reviews). A claim gets a new task each time it needs a person. */
interface ReviewTask {
  id: string;
  claimId: string;
  status: 'Pending' | 'InProgress' | 'Completed';
  assignedTo: string | null;
  assignedToName: string | null;
  assignedAt: string | null;
  assignedBy: string | null;
  assignedByName: string | null;
  assignmentNote: string | null;
  decision: 'Approved' | 'Rejected' | 'NeedsMoreInfo' | null;
  createdAt: string;
  updatedAt: string;
}

interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalCount: number;
}

/** Metadata of a stored file (DocumentService). */
interface StoredDocument {
  id: string;
  claimId: string;
  fileName: string;
  contentType: string;
  fileSize: number;
  uploadedAt: string;
}

const REVIEW_SERVICE_DECISION: Record<ReviewDecision, ReviewTask['decision']> = {
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  NEEDS_INFO: 'NeedsMoreInfo',
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Spring sends { field: "message" }, ASP.NET Core { field: ["message", ...] }. */
function fieldErrors(errors: unknown): Record<string, string> {
  if (!errors || typeof errors !== 'object') return {};
  return Object.fromEntries(
    Object.entries(errors as Record<string, unknown>).map(([field, value]) => [
      field,
      Array.isArray(value) ? value.join(' ') : String(value),
    ]),
  );
}

/** Calls the API Gateway. Throws ApiError for every non-2xx answer. */
async function send(method: string, path: string, body?: unknown, token = getSession()?.token): Promise<Response> {
  const isForm = body instanceof FormData;
  const res = await fetch(`${settings.apiUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  if (!res.ok) {
    // Errors are "problem details": { status, title, detail, errors }.
    const data = await res.json().catch(() => null);
    const errors = fieldErrors(data?.errors);
    const message = data?.detail ?? Object.values(errors)[0] ?? data?.message ?? data?.title ?? res.statusText;
    // The token expired (or the services restarted): sign in again.
    if (res.status === 401 && token && getSession()?.token === token) endSession();
    throw new ApiError(res.status, message || `Request failed (${res.status})`, errors);
  }
  return res;
}

/** The claim's open or latest review task, shown in the UI as the claim's assignment. */
function withAssignment(claim: Claim, tasks: ReviewTask[]): Claim {
  const latest = tasks
    .filter((t) => t.claimId === claim.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const current = latest?.assignedTo && (latest.status !== 'Completed' || claim.status === 'NEEDS_INFO');
  if (!latest || !current) return { ...claim, assignment: undefined };
  return {
    ...claim,
    assignment: {
      assigneeId: latest.assignedTo!,
      assignedById: latest.assignedBy ?? latest.assignedTo!,
      assignedAt: latest.assignedAt ?? latest.updatedAt,
      note: latest.assignmentNote ?? '',
    },
  };
}

/** Calls the services through the API Gateway. */
export class HttpApi implements Api {
  private async request<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
    const res = await send(method, path, body, token ?? getSession()?.token);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  /**
   * auth-service login takes two calls:
   * 1. POST /auth/login → the token
   * 2. GET /auth/me with that token → who the user is (id, email, role)
   */
  async login(email: string, password: string): Promise<Session> {
    const body: AuthLoginRequest = { email, password };
    const { accessToken } = await this.request<AuthTokenResponse>('POST', '/auth/login', body);
    const me = await this.request<AuthUserResponse>('GET', '/auth/me', undefined, accessToken);
    return { token: accessToken, user: userFromAuth(me) };
  }

  /** POST /auth/register → 201 with the new user, 409 if the email is taken, 400 if a field is invalid. */
  async register(email: string, password: string): Promise<void> {
    const body: AuthRegisterRequest = { email, password };
    await this.request<AuthUserResponse>('POST', '/auth/register', body);
  }

  listPolicies() {
    return this.request<Policy[]>('GET', '/policies');
  }

  async listClaims() {
    const claims = await this.request<Claim[]>('GET', '/claims');
    if (!isStaff(getSession()?.user)) return claims;
    const tasks = await this.reviewTasks();
    return claims.map((c) => withAssignment(c, tasks));
  }

  async getClaim(id: string) {
    const claim = await this.request<Claim>('GET', `/claims/${encodeURIComponent(id)}`);
    if (!isStaff(getSession()?.user)) return claim;
    return withAssignment(claim, await this.reviewTasks(id));
  }

  /** ClaimsService saves the claim with the file names, then each file goes to DocumentService. */
  async submitClaim(input: NewClaim, files: File[] = []) {
    const documents = files.length ? files.map((f) => f.name) : input.documents;
    const created = await this.request<Claim>('POST', '/claims', { ...input, documents });
    try {
      await this.upload(created.id, files);
    } catch (e) {
      const reason = e instanceof Error ? e.message : 'upload failed';
      throw new ApiError(
        e instanceof ApiError ? e.status : 500,
        `Claim ${created.id} was saved, but a file could not be uploaded (${reason}). Open the claim and add the file again.`,
      );
    }
    return created;
  }

  /** Uploads the files; ClaimsService learns about them from document.added.v1 a moment later. */
  async addDocuments(claimId: string, files: File[]) {
    const before = await this.getClaim(claimId);
    await this.upload(claimId, files);
    const alreadyListed = files.every((f) => before.documents.some((d) => d.name === f.name));
    return this.waitForClaim(
      claimId,
      (c) => alreadyListed || c.status !== before.status || c.documents.length > before.documents.length,
    );
  }

  /** Employees who can take reviews. ReviewService accepts REVIEWER and ADMIN; AGENT accounts (e.g. AgentService) cannot. */
  async listStaff() {
    const users = await this.request<AuthUserResponse[]>('GET', '/auth/users?role=staff');
    return users.filter((u) => u.role === 'REVIEWER' || u.role === 'ADMIN').map(userFromAuth);
  }

  async assignReview(claimId: string, { assigneeId, note }: AssignInput) {
    const task = await this.openTask(claimId);
    const staff = await this.listStaff().catch(() => [] as User[]);
    await this.request('POST', `/reviews/${task.id}/assign`, {
      assigneeId,
      assigneeName: staff.find((s) => s.id === assigneeId)?.name,
      note,
    });
    return this.getClaim(claimId);
  }

  /** ReviewService records the decision; ClaimsService changes the claim when review.completed.v1 arrives. */
  async submitReview(claimId: string, input: ReviewInput) {
    const task = await this.openTask(claimId);
    await this.request('POST', `/reviews/${task.id}/decision`, {
      decision: REVIEW_SERVICE_DECISION[input.decision],
      reason: input.comment || undefined,
    });
    return this.waitForClaim(claimId, (c) => c.status !== 'NEEDS_REVIEW');
  }

  listHistory() {
    return this.request<AuditEntry[]>('GET', '/claims/history');
  }

  /** Every review task, or one claim's. Employees without access to ReviewService get none. */
  private async reviewTasks(claimId?: string): Promise<ReviewTask[]> {
    const tasks: ReviewTask[] = [];
    try {
      for (let page = 1; page <= 20; page++) {
        const query = new URLSearchParams({ page: String(page), pageSize: '100' });
        if (claimId) query.set('claimId', claimId);
        const result = await this.request<Page<ReviewTask>>('GET', `/reviews?${query}`);
        tasks.push(...result.items);
        if (!result.items.length || tasks.length >= result.totalCount) break;
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) return [];
      throw e;
    }
    return tasks;
  }

  private async openTask(claimId: string): Promise<ReviewTask> {
    const task = (await this.reviewTasks(claimId)).find((t) => t.status !== 'Completed');
    if (!task) throw new ApiError(409, 'This claim has no open review (yet). Reload the page in a moment.');
    return task;
  }

  private async upload(claimId: string, files: File[]) {
    for (const file of files) {
      const form = new FormData();
      form.append('claimId', claimId);
      form.append('file', file, file.name);
      await send('POST', '/documents/upload', form);
    }
  }

  /** Kafka delivers the change a moment later: read the claim again until `done`, for up to ~8 seconds. */
  private async waitForClaim(id: string, done: (c: Claim) => boolean): Promise<Claim> {
    let claim = await this.getClaim(id);
    for (let i = 0; i < 16 && !done(claim); i++) {
      await sleep(500);
      claim = await this.getClaim(id);
    }
    return claim;
  }
}

/**
 * Opens a stored document in a new tab (real backend). DocumentService needs the token,
 * so the file is fetched here and shown from memory instead of a plain link.
 */
export async function openDocument(claimId: string, name: string): Promise<void> {
  // Open the tab now, while the click is still being handled, so it is not blocked as a pop-up.
  const tab = window.open('', '_blank');
  try {
    const res = await send('GET', `/documents/claim/${encodeURIComponent(claimId)}`);
    const stored = ((await res.json()) as StoredDocument[])
      .filter((d) => d.fileName === name)
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];
    if (!stored) throw new ApiError(404, `${name} has not been uploaded.`);
    const file = await (await send('GET', `/documents/${stored.id}`)).blob();
    const url = URL.createObjectURL(file);
    if (tab) {
      tab.location.href = url;
    } else {
      // Pop-ups are blocked: download the file instead of leaving the app.
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (e) {
    tab?.close();
    throw e;
  }
}
