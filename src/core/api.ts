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
  type ReviewInput,
  type Session,
  type User,
} from './models';
import { getSession } from './session';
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

interface ReviewTaskSummary {
  id: string;
  claimId: string;
  status: string;
  assignedTo?: string | null;
  assignedAt?: string | null;
  assignedBy?: string | null;
  assignmentNote?: string | null;
  updatedAt: string;
}

interface ReviewPagedResult {
  items: ReviewTaskSummary[];
}

function mergeAssignment(claim: Claim, task?: ReviewTaskSummary): Claim {
  if (!task?.assignedTo) return claim;
  return {
    ...claim,
    assignment: {
      assigneeId: task.assignedTo,
      assignedById: task.assignedBy ?? task.assignedTo,
      assignedAt: task.assignedAt ?? task.updatedAt,
      note: task.assignmentNote ?? '',
    },
  };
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

/** Calls the services through the API Gateway. */
export class HttpApi implements Api {

  async listClaims(): Promise<Claim[]> {
    const claims = await this.request<Claim[]>('GET', '/claims');
    if (!isStaff(getSession()?.user)) return claims;

    const reviews = await this.request<ReviewPagedResult>('GET', '/reviews?pageSize=100').catch(() => null);
    if (!reviews) return claims;

    const byClaim = new Map<string, ReviewTaskSummary>();
    for (const r of reviews.items) {
      if (!byClaim.has(r.claimId) && r.status.toUpperCase() !== 'COMPLETED') {
        byClaim.set(r.claimId, r);
      }
    }
    return claims.map((c) => mergeAssignment(c, byClaim.get(c.id)));
  }

  async getClaim(id: string): Promise<Claim> {
    const claim = await this.request<Claim>('GET', `/claims/${id}`);
    if (!isStaff(getSession()?.user)) return claim;

    const reviews = await this.request<ReviewPagedResult>(
      'GET',
      `/reviews?claimId=${encodeURIComponent(id)}&pageSize=20`,
    ).catch(() => null);
    const open = reviews?.items.find((r) => r.status.toUpperCase() !== 'COMPLETED');
    return mergeAssignment(claim, open);
  }

  private async findOpenReviewId(claimId: string): Promise<string> {
    const reviews = await this.request<ReviewPagedResult>(
      'GET',
      `/reviews?claimId=${encodeURIComponent(claimId)}&pageSize=20`,
    );
    const open = reviews.items.find((r) => r.status.toUpperCase() !== 'COMPLETED') ?? reviews.items[0];
    if (!open) {
      throw new ApiError(404, `No open review task found for ${claimId}.`);
    }
    return open.id;
  }

  async assignReview(claimId: string, input: AssignInput): Promise<Claim> {
    const reviewId = await this.findOpenReviewId(claimId);
    const staff = await this.listStaff().catch(() => []);
    const assignee = staff.find((u) => u.id === input.assigneeId);

    await this.request('POST', `/reviews/${reviewId}/assign`, {
      assigneeId: input.assigneeId,
      assigneeName: assignee?.name ?? assignee?.email,
      note: input.note,
    });
    return this.getClaim(claimId);
  }

  async submitReview(claimId: string, input: ReviewInput): Promise<Claim> {
    const reviewId = await this.findOpenReviewId(claimId);
    const decision = input.decision === 'NEEDS_INFO' ? 'NEEDS_MORE_INFO' : input.decision;

    await this.request('POST', `/reviews/${reviewId}/decision`, {
      decision,
      reason: input.comment,
    });
    return this.getClaim(claimId);
  }

  private async request<T>(method: string, path: string, body?: unknown, token = getSession()?.token): Promise<T> {
    const res = await fetch(`${settings.apiUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      // Spring services answer errors as "problem details": { status, title, detail }.
      const data = await res.json().catch(() => null);
      throw new ApiError(res.status, data?.detail ?? data?.message ?? res.statusText, data?.errors ?? {});
    }
    return res.json() as Promise<T>;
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
  // listClaims() {
  //   return this.request<Claim[]>('GET', '/claims');
  // }
  // getClaim(id: string) {
  //   return this.request<Claim>('GET', `/claims/${id}`);
  // }
  async submitClaim(claim: NewClaim, files?: File[]): Promise<Claim> {
    const created = await this.request<Claim>('POST', '/claims', claim);
    if (files?.length) {
      return this.addDocuments(created.id, files);
    }
    return created;
  }
  
  async addDocuments(claimId: string, files: File[]): Promise<Claim> {
  const token = getSession()?.token;

  for (const file of files) {
    const form = new FormData();
    form.append('claimId', claimId);
    form.append('file', file);

    const res = await fetch(`${settings.apiUrl}/documents/upload`, {
      method: 'POST',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: form,
    });

    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new ApiError(res.status, data?.detail ?? data?.message ?? res.statusText, data?.errors ?? {});
    }
  }

  return this.getClaim(claimId);
  }
  async listStaff(): Promise<User[]> {
    const users = await this.request<AuthUserResponse[]>('GET', '/auth/users?role=staff');
    return users.map(userFromAuth);
  }
  // assignReview(claimId: string, input: AssignInput) {
  //   return this.request<Claim>('PUT', `/reviews/${claimId}/assignment`, input);
  // }
  // submitReview(claimId: string, input: ReviewInput) {
  //   return this.request<Claim>('POST', `/reviews/${claimId}/decision`, input);
  // }
  listHistory() {
    return this.request<AuditEntry[]>('GET', '/claims/history');
  }
}

export async function openDocument(
  claimId: string,
  fileName: string,
  documentId?: string | null,
): Promise<void> {
  const token = getSession()?.token;
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  let id = documentId ?? null;

  // If Claim.documents doesn't have documentId yet, look it up from DocumentService
  if (!id) {
    const listRes = await fetch(`${settings.apiUrl}/documents/claim/${encodeURIComponent(claimId)}`, { headers });
    if (!listRes.ok) {
      throw new ApiError(listRes.status, listRes.statusText);
    }
    const docs = (await listRes.json()) as Array<{ id: string; fileName: string }>;
    const match = docs.find((d) => d.fileName.toLowerCase() === fileName.toLowerCase());
    if (!match) {
      throw new ApiError(404, `${fileName} has not been uploaded.`);
    }
    id = match.id;
  }

  const res = await fetch(`${settings.apiUrl}/documents/${id}`, { headers });
  if (!res.ok) {
    throw new ApiError(res.status, res.statusText);
  }

  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank', 'noopener');
}