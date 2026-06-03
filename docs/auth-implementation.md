# Authentication & Supabase Migration Plan

**STATUS: IMPLEMENTED — then MIGRATED OFF SUPABASE (2026-05-30).**

> ⚠️ **This document is historical.** Auth was originally built on Supabase (as described below), but has since been migrated to a **standalone PostgreSQL + self-hosted auth** stack to avoid the Supabase free-tier auto-pausing. The current implementation:
> - **DB:** standalone Postgres via Bun's native `Bun.sql` (`db.ts`) — `users`, `chats`, `refresh_tokens` tables, ownership enforced in-app by `user_id` (no RLS).
> - **Auth:** `auth.ts` — `Bun.password` (argon2) password hashing, HS256 JWT access tokens (7-day), and rotating opaque refresh tokens (30-day, hashed in `refresh_tokens`).
> - **Token transport (T5, 2026-05-30):** tokens are delivered as **httpOnly, `SameSite=Strict` cookies** (`access_token` at `Path=/`, `refresh_token` at `Path=/auth`; `Secure` over HTTPS), NOT `localStorage`. `getUserFromRequest` reads the cookie with an `Authorization: Bearer` fallback for non-browser clients/tests; `POST /auth/logout` revokes the refresh token + clears the cookies. The Phase-3 `localStorage`/Bearer snippets below are superseded.
> - **Config:** `DATABASE_URL` + `JWT_SECRET` (replaced `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY`).
> - **Tables auto-create** on server startup via `initDb()`.
> - Endpoint JSON shapes were preserved, so the frontend (`main.ts`) was unchanged.
>
> See `tasks.md` (T6) and the `README.md` setup section for the current setup. The Supabase-specific content below is kept for reference only.

## Overview
Add authentication to the AskDocs Chat app with two modes:
- **Anonymous mode**: App works fully, but chats are not persisted (in-memory only)
- **Authenticated mode**: Chats saved to Supabase database (replaces JSON file storage)

---

## Phase 1: Supabase Setup

### 1.1 Database Schema
Create tables in Supabase:

```sql
-- Users table (managed by Supabase Auth, but we need a profiles table for metadata)
CREATE TABLE profiles (
  id UUID REFERENCES auth.users(id) PRIMARY KEY,
  email TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Chats table
CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  rag TEXT NOT NULL,
  messages JSONB NOT NULL DEFAULT '[]',
  pinned BOOLEAN DEFAULT FALSE,
  folder TEXT,
  tags TEXT[] DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Index for faster user queries
CREATE INDEX idx_chats_user_id ON chats(user_id);
CREATE INDEX idx_chats_updated_at ON chats(updated_at DESC);

-- Row Level Security (RLS)
ALTER TABLE chats ENABLE ROW LEVEL SECURITY;

-- Users can only see/modify their own chats
CREATE POLICY "Users can view own chats" ON chats
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own chats" ON chats
  FOR INSERT WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own chats" ON chats
  FOR UPDATE USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own chats" ON chats
  FOR DELETE USING (auth.uid() = user_id);

-- Profiles RLS
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own profile" ON profiles
  FOR SELECT USING (auth.uid() = id);

CREATE POLICY "Users can update own profile" ON profiles
  FOR UPDATE USING (auth.uid() = id);

-- Trigger to create profile on signup
CREATE OR REPLACE FUNCTION handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO profiles (id, email)
  VALUES (NEW.id, NEW.email);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION handle_new_user();
```

### 1.2 Environment Configuration
Add to `.env`:
```
SUPABASE_URL=your_supabase_url
SUPABASE_PUBLISHABLE_KEY=sb_publishable_your_key_here
```

---

## Phase 2: Backend Changes (server.ts)

### 2.1 Add Supabase Client
```typescript
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_PUBLISHABLE_KEY!
);
```

### 2.2 Authentication Middleware
- Extract JWT from `Authorization: Bearer <token>` header
- Validate token with Supabase
- Pass user context to handlers

### 2.3 Modified Chat Endpoints

| Endpoint | Anonymous | Authenticated |
|----------|-----------|---------------|
| `GET /chats` | Return empty `[]` | Query Supabase for user's chats |
| `POST /chats` | Return 401 or no-op | Insert into Supabase |
| `GET /chats/:id` | Return 404 | Query Supabase |
| `PUT /chats/:id` | Return 401 or no-op | Update in Supabase |
| `DELETE /chats/:id` | Return 401 or no-op | Delete from Supabase |

### 2.4 New Auth Endpoints
```
POST /auth/signup     - Create account (email/password)
POST /auth/login      - Login, returns JWT
POST /auth/logout     - Logout (client-side token removal)
GET  /auth/me         - Get current user info
POST /auth/refresh    - Refresh JWT token
```

---

## Phase 3: Frontend Changes (main.ts)

### 3.1 Auth State Management
```typescript
interface AuthState {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
}

let authState: AuthState = {
  user: null,
  token: localStorage.getItem("auth_token"),
  isAuthenticated: false
};
```

### 3.2 Auth UI Components

**Login/Signup Modal:**
- Email input
- Password input
- Toggle between login/signup
- Error display
- "Continue as guest" option

**Header Auth Section:**
- When logged out: "Login" button
- When logged in: User email + "Logout" button

### 3.3 Anonymous Mode Behavior
- Chats stored in memory only (`let anonymousChats: Chat[] = []`)
- Warning banner: "You're in guest mode. Chats won't be saved. Login to save your chats."
- All features work, just no persistence
- On login: Offer to save current anonymous chats to account

### 3.4 Authenticated Mode Behavior
- All API calls include `Authorization: Bearer <token>` header
- Chats fetched from / saved to Supabase
- Auto-save works as current implementation
- Token refresh on expiry

### 3.5 Modified Functions
```typescript
// Add auth header to all fetch calls
function authFetch(url: string, options: RequestInit = {}) {
  if (authState.token) {
    options.headers = {
      ...options.headers,
      "Authorization": `Bearer ${authState.token}`
    };
  }
  return fetch(url, options);
}

// Update saveCurrentChat to handle anonymous mode
async function saveCurrentChat() {
  if (!authState.isAuthenticated) {
    // Store in memory only
    const idx = anonymousChats.findIndex(c => c.id === currentChatId);
    if (idx >= 0) anonymousChats[idx] = currentChat;
    else anonymousChats.push(currentChat);
    return;
  }
  // Existing save logic with authFetch
}
```

---

## Phase 4: UI/UX Design

### 4.1 Auth Modal Styles
- Centered modal with backdrop
- Clean form design matching existing modals
- Loading states for auth actions
- Error message display

### 4.2 Header Layout
```
[Sidebar Toggle] [RAG Selector] [New Chat]  ...spacer...  [Login/User]
```

### 4.3 Guest Mode Banner
- Subtle yellow/orange warning bar below header
- Dismissible but reappears on new session
- "Login" link in banner text

---

## Phase 5: Migration Strategy

### 5.1 For Existing Users
- Keep JSON file storage as fallback during transition
- Add migration script to import JSON chats to Supabase
- One-time import on first authenticated login

### 5.2 Migration Script
```typescript
// migrate-chats.ts
async function migrateUserChats(userId: string, jsonChats: Chat[]) {
  for (const chat of jsonChats) {
    await supabase.from("chats").upsert({
      id: chat.id,
      user_id: userId,
      title: chat.title,
      rag: chat.rag,
      messages: chat.messages,
      pinned: chat.pinned || false,
      folder: chat.folder || null,
      tags: chat.tags || [],
      created_at: chat.createdAt,
      updated_at: chat.updatedAt
    });
  }
}
```

---

## Implementation Order

1. **Database Setup** - Create Supabase tables and RLS policies
2. **Backend Auth** - Add Supabase client, auth endpoints, middleware
3. **Backend Chat Migration** - Update chat endpoints to use Supabase
4. **Frontend Auth State** - Add auth state management
5. **Frontend Auth UI** - Login/signup modal, header section
6. **Frontend Anonymous Mode** - In-memory chat storage
7. **Frontend Integration** - Connect auth with chat operations
8. **Testing** - Test both modes thoroughly
9. **Migration Script** - Import existing JSON chats (optional)
10. **Cleanup** - Remove JSON file storage code (after migration)

---

## Files to Modify

| File | Changes |
|------|---------|
| `server.ts` | Add Supabase client, auth endpoints, middleware, update chat handlers |
| `main.ts` | Add auth state, auth UI, anonymous mode, authFetch wrapper |
| `index.html` | Add auth modal HTML, header auth section, guest banner |
| `style.css` | Add auth modal styles, guest banner styles |
| `package.json` | Add `@supabase/supabase-js` dependency |
| `.env` | Add Supabase credentials |

---

## Security Considerations

- Session tokens are kept in **httpOnly `SameSite=Strict` cookies** (never in localStorage / the JSON body); `Secure` is added over HTTPS (T5)
- Per-user scoping is enforced in the data layer — every chat query is keyed by the authenticated `user_id`
- Password policy enforced server-side in `validatePassword` (`auth.ts`): min 8 / max 128 chars, common-password blocklist, no single-character passwords (T49)
- Signup is enumeration-resistant: one generic error for taken email/username + constant-time hashing (T48)
- Auth endpoints are rate-limited: per-IP on signup/login + per-email failed-login lockout (T46)
- Strict CSP + security headers on every response (T47); HTTPS required for production deployment

---

## Optional Enhancements (Future)

- [ ] OAuth providers (Google, GitHub)
- [ ] Password reset flow
- [ ] Email verification
- [ ] Session management (see active sessions)
- [ ] Account deletion
- [ ] Export all user data

---

## Setup Instructions

### 1. Create Supabase Project
Go to https://app.supabase.com and create a new project.

### 2. Run Database Schema
In Supabase SQL Editor, run the schema from Phase 1.1 above (the CREATE TABLE statements).

### 3. Configure Environment
Copy `.env.example` to `.env` and fill in your Supabase credentials:
```
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_PUBLISHABLE_KEY=sb_publishable_your_key_here
```

### 4. Start the App
```bash
bun run dev
```

The app will now support:
- **Guest mode**: Chats stored in browser memory only (no persistence)
- **Authenticated mode**: Chats saved to Supabase database
