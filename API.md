# MAKPHALT DMS API — Endpoint reference

Base URL: `http://localhost:4000/api`
Auth: send `Authorization: Bearer <accessToken>` (from `POST /auth/login`).

Roles: **ADMIN**, **MANAGER**, **SALES**.

---

## Health
`GET /health` → `{ status: "ok", ts }` — no auth.

---

## Auth

### `POST /auth/login`  — public (rate-limited)
```json
{ "username": "rishabh", "password": "ChangeMe123!" }
```
→ `200`
```json
{
  "accessToken": "eyJhbGc…",
  "user": { "id": "…", "fullName": "Rishabh Jaini", "username": "rishabh", "role": "ADMIN", … }
}
```

### `GET /auth/me`  — any authenticated user
Returns the current user profile.

### `POST /auth/logout`  — any authenticated user
Stateless — client discards the token. `{ "success": true }`.

---

## Dashboard

### `GET /dashboard/overview`  — any authenticated user
Returns stats, category distribution, storage trend, recent uploads, most viewed/
downloaded, and recent activity. SALES users only see documents in categories they
have permission to view.

---

## Users  *(ADMIN only — this is the admin panel API)*

### `GET /users`
List all users with permissions and document counts.

### `POST /users`
```json
{
  "fullName": "Arun Joshi",
  "username": "arunjoshi",
  "password": "Sales123!",
  "email": "arunjoshi@makphalt.com",   // optional
  "role": "SALES",                       // ADMIN | MANAGER | SALES
  "department": "Sales",                 // optional
  "categoryIds": ["cat_id_1", "cat_id_2"]
}
```

### `PATCH /users/:id`
Any subset of: `fullName`, `email`, `role`, `department`, `status`, `categoryIds`.

### `POST /users/:id/disable`  ·  `POST /users/:id/enable`
Toggle account status.

### `POST /users/:id/reset-password`
```json
{ "password": "NewPass123!" }
```

### `DELETE /users/:id`
Soft-delete (cannot delete your own account).

**Lockout guard** (`400`): an admin can't remove their own ADMIN role, disable
or delete themselves, and the last active ADMIN can't be demoted, disabled or
deleted.

### `PUT /users/:id/category-access`
```json
{ "categoryIds": ["cat_id_1"] }
```
Replaces the user's viewable categories (validated: array of ids).

---

## Categories

### `GET /categories?includeArchived=false`  — any authenticated user
List categories with document counts.

### `POST /categories`  — ADMIN / MANAGER
```json
{ "name": "Warranty Docs", "color": "#2563EB", "icon": "shield", "description": "…" }
```

### `PATCH /categories/:id`  — ADMIN / MANAGER
Any subset of: `name`, `color`, `icon`, `description`, `archived`, `sortOrder`.

### `DELETE /categories/:id`  — ADMIN / MANAGER
Soft-delete. Rejected (409) if the category still contains documents.

---

## Share links

Visibility rule for all of these: a document the caller can't view answers
`404 Document not found` (never `403`), so ids can't be probed.

### `POST /documents/:id/share`  — any user who can view the document
```json
{ "password": "optional", "expiresInHours": 168, "maxViews": 10 }
```
`expiresInHours` is 1–8760 and defaults to **168 (7 days)** when omitted —
links always expire. → `{ token, url, expiresAt, passwordProtected }`

### `GET /documents/:id/shares`  — any user who can view the document
Active links (not revoked, not expired, view limit not reached), newest
first. ADMIN sees every link of the document; others only links they created.
→ `[{ id, url, createdAt, expiresAt, maxViews, viewCount, passwordProtected, createdBy: { id, fullName } }]`

### `POST /documents/:id/shares/:shareId/revoke`  — the link's creator or ADMIN
Turns the link off (idempotent). `404` if the link doesn't exist or isn't
yours. → `{ "success": true }`

### Public: `GET /share/:token` · `POST /share/:token/access`
No login. Every unusable link answers the same `404`: unknown, revoked,
expired, view limit reached, document deleted — or its creator was
disabled/deleted or lost view access to the document's category.

---

## Activity

### `GET /activity?action=DOWNLOAD&limit=50&cursor=<id>`  — ADMIN / MANAGER
Cursor-paginated activity feed. `action` is optional
(UPLOAD | DOWNLOAD | VIEW | SHARE | DELETE | LOGIN | AI_SEARCH | LINK_VIEW | EXPORT).
→ `{ "items": [...], "nextCursor": "…" | null }`

---

## Error shape
All errors return:
```json
{ "message": "Human-readable message", "details": [ … ] }  // details only for validation
```
Status codes: `400` validation · `401` unauthenticated · `403` forbidden ·
`404` not found · `409` conflict · `429` rate-limited · `500` server error.
