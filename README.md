# PotentPolicy — Fullstack E-Consultation Platform

> **A structured, multi-tenant e-consultation and policy governance platform for private institutions.**  
> Enables universities, corporations, healthcare providers, and governance bodies to enroll verified stakeholders, run structured policy consultations, simulate and inspect participation end-to-end, and make transparent, data-informed policy decisions with strict tenant isolation.

---

## Table of Contents

- [1. Overview & Core Capabilities](#1-overview--core-capabilities)
- [2. Technology Stack](#2-technology-stack)
- [3. System Architecture (5-Service Topology)](#3-system-architecture-5-service-topology)
- [4. Summary of Recent Changes & Enhancements](#4-summary-of-recent-changes--enhancements)
- [5. Implemented Modules & User Flows](#5-implemented-modules--user-flows)
  - [5.1 Organisation & Administrator Governance](#51-organisation--administrator-governance)
  - [5.2 Campaign Manager Onboarding & Governance](#52-campaign-manager-onboarding--governance)
  - [5.3 Stakeholder Directory, Verification & Bulk Import](#53-stakeholder-directory-verification--bulk-import)
  - [5.4 Consultation Campaigns, Peer Permissions & Responses](#54-consultation-campaigns-peer-permissions--responses)
  - [5.5 Stakeholder Consultation Portal (OTP-Verified)](#55-stakeholder-consultation-portal-otp-verified)
  - [5.6 Enterprise Password Reset Flow](#56-enterprise-password-reset-flow)
  - [5.7 PotentMail (Corporate Webmail Client)](#57-potentmail-corporate-webmail-client)
  - [5.8 PotentSim (Verification & Consultation Simulator)](#58-potentsim-verification--consultation-simulator)
  - [5.9 Policy Consultation Analysis (Campaign Manager & Shared View)](#59-policy-consultation-analysis-campaign-manager--shared-view)
- [6. Role Permissions Matrix](#6-role-permissions-matrix)
- [7. Steps to Run the Project](#7-steps-to-run-the-project)
- [8. Environment Variables](#8-environment-variables)
- [9. Database Schema Overview](#9-database-schema-overview)
- [10. REST API Reference](#10-rest-api-reference)
- [11. Automated Testing](#11-automated-testing)
- [12. Security & Design Decisions](#12-security--design-decisions)
- [Copyright Notice & Restrictions](#copyright-notice--restrictions)

---

## 1. Overview & Core Capabilities

**PotentPolicy** partitions every organisation by `organisation_id`, separating tenant governance (**Administrator**) from policy consultation execution (**Campaign Manager**) and verified policy feedback (**Stakeholder**):

1. **Multi-Tenant Institutional Onboarding**: 4-step Administrator setup with immediate Step-1 6-digit email OTP verification, institutional profile editor, confidential 10-character Organisation Code provisioning, and dashboard activation email.
2. **Strict Role-Isolated Authentication**: Administrators can only log in through the **Administrator Portal**, and Campaign Managers can only log in through the **Campaign Manager Portal**.
3. **Peer Collaboration & Admin Oversight**: Campaign Managers in the same organisation can view peer campaigns (read-only by default) and edit peer consultations only when explicitly authorised by an Administrator via **Manage Access**.
4. **Structured 5-Type Consultations**: Supports `TEXT`, `RADIO`, `CHECKBOX`, `DROPDOWN`, and `RATING` questions, auto-saved local drafts, cohort assignment, and paginated stakeholder response tables (`Page 1, 2, 3...`).
5. **OTP-Protected Stakeholder Feedback**: Invited stakeholders arriving via email link are immediately notified if they have already submitted; otherwise they verify their registered email + 6-digit OTP via mail before submitting one response per consultation.
6. **Bulk CSV / Excel Imports with Duplicate Protection**: SheetJS-powered roster imports validate emails and Stakeholder IDs across manual and bulk flows, giving Admins an **Overwrite Existing** vs **Add New Only (Skip Duplicates)** choice.
7. **Built-in Companion Apps (`PotentMail` & `PotentSim`)**: Local webmail inbox (`:5174`) and automated verification/consultation simulation console (`:5175`) synced live with the backend API.
8. **Per-Stakeholder Email Delivery & Manual Invites**: Each stakeholder is set to `PotentMail` or `Both` (PotentMail + real Gmail SMTP). Uploading stakeholders never emails them automatically; Admins send verification invites on demand (single or **Send Invite to All**).
9. **Policy Consultation Analysis & Executive Sharing**: Manually triggered NLP sentiment analysis on completed (`CLOSED`) campaigns with a strict 5-day active window (**Consultation Analysis**) and automatic archive rollover (`> 5` days) into **Saved Analysis History** with title/code search. Includes turnout, polarity, ratings, departmental alignment, a plain-English Final Consultation Decision banner (`Ready to Approve`, `Approve with Small Changes`, `Revise Before Approving`, `Major Changes Needed`), standalone **Key Consultation Takeaways**, paginated question breakdowns (`>5` open-text answers scroll inside custom-themed question boxes), clean **Delete** controls, credential-gated **Share** links (`/shared-analysis`) for Admins/Campaign Managers, and a dedicated multi-page infographic **Print Briefing** export showing full un-paginated feedback, PotentPolicy & organisation logos, SVG metrics, and a `"Powered by PotentPolicy"` footer watermark.

---

## 2. Technology Stack

| Layer | Technology | Version | Purpose |
|---|---|---:|---|
| **Frontend UI** | React | `^19.2.8` | Reactive UI across PotentPolicy, PotentMail, and PotentSim |
| **Bundler & Dev Server** | Vite | `^8.3.0` | Fast HMR dev servers and optimized production builds |
| **Client Routing** | React Router DOM | `^7.18.4` | Route definitions, query parameter handling, and `ProtectedRoute` guards |
| **Spreadsheets** | SheetJS (`xlsx`) | `^0.18.5` | Client-side parsing and template export for `.xlsx`, `.xls`, and `.csv` rosters |
| **Icons** | Lucide React | `^1.49.0` | Consistent UI icons across dashboards, modals, and companion apps |
| **Backend Runtime** | Node.js | `>=18.0.0` | Server execution runtime and ES module support |
| **API Framework** | Express | `^5.3.0` | REST API routing, rate limiting, CORS, and authentication middleware |
| **PostgreSQL Client** | `pg` | `^8.23.1` | Cloud PostgreSQL / Supabase pooler connectivity with SSL & retry handling |
| **In-Memory Fallback** | `pg-mem` | `^3.0.14` | Zero-config in-memory PostgreSQL adapter used when `DATABASE_URL` is absent or unreachable |
| **Hashing & Auth** | `bcryptjs` / `jsonwebtoken` | `^3.0.3` / `^9.0.3` | Password & OTP bcrypt hashing and signed JWT role/participation sessions |
| **Email Delivery** | `nodemailer` / Capture Outbox | `^10.1.7` | SMTP delivery (`EMAIL_MODE=smtp`) or captured local inbox (`EMAIL_MODE=capture`) |
| **Python NLP Service** | Python / `Flask` / `vaderSentiment` | `3.x` / `>=3.1.0` / `>=3.3.2` | Text pre-processing & VADER sentiment polarity microservice (`nlp-service/app.py`) |
| **Linter** | `oxlint` | `^1.81.0` | Fast static linting across frontend and server modules |

---

## 3. System Architecture (5-Service Topology)

```mermaid
flowchart LR
    subgraph Client Applications
        A["PotentPolicy Web App\nPort 5173\n(Admin, Manager, Stakeholder)"]
        B["PotentMail Webmail\nPort 5174\n(Captured Mail Inbox)"]
        S["PotentSim Tool\nPort 5175\n(Verification & Feedback Bot)"]
    end

    subgraph Backend & NLP Layer
        C["PotentPolicy REST API\nPort 5000\n(Node.js + Express 5)"]
        F["Python NLP Microservice\nPort 5001\n(Flask + vaderSentiment)"]
    end

    subgraph Data Layer
        D[("PostgreSQL / Supabase\nvia DATABASE_URL")]
        E[("pg-mem Adapter\nIn-Memory Fallback")]
    end

    A -->|"/api (JWT & Participation)"| C
    B -->|"/api/dev/emails"| C
    S -->|"/api/dev/* & /api/participate/*"| C
    C -->|"/sentiment & /sentiment/batch"| F
    C --> D
    C -.->|"Fallback if offline"| E
```

| Service | Port | Command | Purpose |
|---|---:|---|---|
| **Backend API** | `5000` | `npm run server` | REST API, PostgreSQL/pg-mem storage, auth, rate limiting, and outbox sync |
| **Python NLP Service** | `5001` | `npm run nlp` | Flask REST service (`nlp-service/app.py`) performing text cleaning & VADER sentiment classification |
| **PotentPolicy App** | `5173` | `npm run dev` | Public portal, portal-isolated Login/Register, Governance Dashboard, and `/participate` |
| **PotentMail** | `5174` | `npm run mail` | Corporate webmail simulator displaying OTPs, invites, and activation emails |
| **PotentSim** | `5175` | `npm run sim` | Simulator for batch stakeholder enrollment verification and consultation response synthesis |

---

## 4. Summary of Recent Changes & Enhancements

### Security & Authentication
- **Strict Portal Role Separation**: Signing in via the Administrator portal rejects Campaign Manager accounts (and vice versa) on both frontend and `POST /api/auth/login`.
- **Clean Production Login UI**: Removed all demo accounts, quick-login shortcuts, and demo toggles from the Administrator and Campaign Manager login portals.
- **Hidden Organisation Code on Manager Activation**: Campaign Manager activation confirmation screens no longer expose the confidential Organisation Code.
- **OTP-Verified Consultation Portal**: Unsubmitted stakeholders clicking an email consultation link land on the **Stakeholder Consultation Portal**, enter their registered email, verify a 6-digit OTP delivered via PotentMail (`POST /api/participate/request-otp` + `POST /api/participate/verify-otp`), and then fill out the form.

### Campaign Governance & Permissions
- **Peer Campaign Visibility & Read-Only Enforcement**: Campaign Managers can filter between own (`MINE`), peer (`OTHERS`), and all (`ALL`) organisation campaigns. When viewing only own campaigns, the redundant Campaign Manager column is hidden; when viewing peer or Admin lists, the owner's name is shown.
- **Admin Unified Access & Ownership Control (`Manage Access`)**: Campaign Managers cannot edit, assign cohorts, launch, resend invites, close, restart, or delete responses for another manager's campaign unless an Administrator grants edit permission. From a single **Manage Access** button in the Admin table, Admins can both reassign primary campaign ownership (`PATCH /api/campaigns/:id/reassign`) and toggle peer Campaign Manager edit access (`PUT /api/campaigns/:id/edit-permissions`).
- **Draft vs Active/Closed Deletion & Revert**: Draft campaigns can be permanently deleted directly with a confirmation warning (no deletion reason required). Active/closed deletion moves consultations to **Deleted Campaign History** with an audit reason; Admins can permanently purge or revert deleted/closed consultations back to `DRAFT` (managers with edit rights can restart `CLOSED` campaigns).
- **Consistent Feature Parity**: Full draft visibility in the Campaigns table, unsaved-tab navigation warnings, and all lifecycle controls apply uniformly across every organisation.

### Stakeholder Directory, UI Polish & Simulators
- **Duplicate Validation & Bulk Import Conflict Resolution**: Manual entry and bulk CSV/Excel imports check both email and Stakeholder ID for duplicates; bulk uploads prompt the Admin to choose between **Overwrite Existing** or **Add New Only (Skip Duplicates)**.
- **Filtered Bulk Selection & Deactivate-Then-Delete Preservation**: Single-click **Delete All** and group checkbox deletion for Stakeholders and Campaign Managers; **Select All** selects only rows matching the active role/status filter. Stakeholders who participated in consultations can be permanently deleted from the directory once deactivated (`INACTIVE`), while snapshot columns preserve their full roster details and submitted feedback inside historical campaign records. Fixed deletion responses so clean deletions no longer surface false `"Request failed"` errors.
- **Aligned Campaign Actions, Roster Status & Paginated Responses**: Campaign table row actions cleanly group lifecycle controls and governance controls on one aligned row per status (`Edit` / `Launch` / `Delete` for drafts, with `Launch` enabled once the draft has reached **Review & Publish** and saved; `Resend Invites` / `Extend Date` / `Complete` / `Delete` for active campaigns; `Analysis` / `Restart / Revert` / `Delete` for completed campaigns, showing `Analysis` only once feedback is completed and without duplicate `Responses` buttons). Campaign Managers can request deletion via email to the Administrator for both active (`OPEN`) and completed (`CLOSED`) campaigns. The Assigned Stakeholders roster cleanly distinguishes **Invitation Status** (`Sent` / `Not Sent`) from **Submission Status** (`Submitted` / `Awaiting Feedback`), and the Responses modal supports numbered pagination (`Page 1, 2, 3...`), `Previous` / `Next`, and a `10 / 15 / 25 / 50` rows-per-page selector.
- **PotentSim & PotentMail Real-Time Sync**:
  - Added an **Organisation Filter** across PotentSim's verification and consultation tabs, plus strictly showing only active `OPEN` campaigns within their active date window.
  - Fixed multi-selection state (`+5`, `+10`, checkboxes) so **Verify Selected** processes every selected pending stakeholder, added per-participant checkboxes with **Simulate Selected** / **Simulate All** in active consultation cards, and fixed `participateRateLimiter` keying so simulations for >8 stakeholders succeed cleanly.
  - Synced PotentMail account switching with the reading pane (`selectedEmail`), kept PotentMail styled as normal corporate mail, and updated `GET /api/dev/emails` + `/participate` so submitted links immediately show **`Feedback Already Recorded`**.

### Latest Enhancements
- **Verified Administrator Ownership Transfer & Account Deletion**: Assigning a new Administrator (`Option 2` in Delete Account) no longer deletes the outgoing Admin or requires entering the incoming Admin's password upfront. Instead, a 24-hour verification link and 6-digit OTP are emailed to the new corporate email (matching the org domain, configured Department dropdown, and optional 10-digit phone). Once the new Admin verifies via Organisation Code + OTP and creates their own compliant password (with visibility eye toggles), the system automatically updates `organisations.contact_email` and triggers a 5-second countdown before logging out and deleting the previous Admin account. Option 1 (promoting an existing Campaign Manager) also syncs `organisations.contact_email` automatically.
- **Unified Organisation `Departments` Validation & Auto-Synced Domains**: Renamed `"Primary Departments"` to **`Departments`** and removed remaining-department counters. Supports comma-separated multi-department input during registration, stores empty default department on newly registered Admins until edited, enforces 10-digit numeric phone and numeric PIN/Postal validation across forms, and syncs `organisations.domain` + `contact_email` whenever an Admin verifies a new email domain. All profile, manual add, and admin transfer forms use dropdowns backed by the organisation's saved departments; bulk CSV/Excel templates export column headers only, canonicalize case-insensitive department matches automatically, display aligned 2-paragraph blocked/allowed department messages, and allow importing all valid matched records directly with `Import X ...` (automatically excluding unmatched rows).
- **Two-Step Deactivate-Then-Delete & Unregistered Bulk Invites**: **Delete All** in the Stakeholder Directory and Campaign Managers tab walks through **Deactivate All** first (with confirmation and success notice) before prompting to permanently delete all records. Bulk **Send Invite to All** targets `NOT_REGISTERED` stakeholders only.
- **Unsaved Profile Edit Navigation Guard**: Switching dashboard tabs while editing **Personal Profile** (Admin or Campaign Manager) or **Organisation Profile** (Admin) automatically exits clean edit mode when untouched, or opens a **Discard Changes** / **Continue** modal when unsaved modifications exist.
- **Manager Setup Polish**: On `/register/manager`, Department uses a dropdown of the organisation's configured departments, Contact Number is optional (10 digits when supplied), Official Email omits extra suffix labels, and right-aligned input icons no longer overlap text.
- **Scheduled Future Consultations, Sticky Errors & Form Builder Fix**: Feedback campaigns published or launched with an opening date & time in the future remain in `DRAFT` (`scheduled_launch = TRUE`, invites held as `PENDING`) and automatically activate to `OPEN` with invitations dispatched when the scheduled start time arrives. Wizard validation alerts stay sticky at the top of the scrolled viewport, and switching question types across `RADIO`, `CHECKBOX`, and `DROPDOWN` updates untouched default option sets with distinct type-specific indicators.
- **Policy Analysis & Executive Sharing Overhaul**:
  - **5-Day Tab Separation & Searchable History**: **Consultation Analysis** displays analyses performed within the past **5 days** (and pending `CLOSED` campaigns awaiting `Get Analysis`), while analyses performed **more than 5 days ago** automatically appear in **Saved Analysis History** with a title/code search bar. Opening a historical report stays cleanly inside the **Saved Analysis History** tab without switching tabs or showing extra blue status cards or post-revert `(Now DRAFT)` status badges.
  - **Revamped Restart / Revert Workflow & Cycle Date Isolation**: Reverting a `CLOSED` campaign that has already been analyzed (`analysis_ran_at` set) immediately returns it to `DRAFT` without a confirmation modal while archiving its snapshot independently. Reverting an un-analyzed campaign displays a focused warning that collected responses will be discarded and cannot be analyzed later. Every revert clears prior dates (`opening_date`, `closing_date`, `published_at`, `analysis_ran_at`) and responses so re-conducted cycles track their own latest conducted and analyzed timestamps cleanly, and passive `GET` views no longer overwrite snapshot timestamps.
  - **Tokenized Analysis Sharing (`/shared-analysis`)**: Added a flat theme-colored **Share** button beside **Print Briefing** and **Delete** in the report toolbar (`CampaignAnalysisSkeleton.jsx`). Managers select active Admins or peer Campaign Managers (`GET /api/campaigns/share-recipients`) to email a 7-day tokenized link (`POST /api/campaigns/:id/share-analysis`); recipients verify via **Organisation Code** + account **password** (`POST /api/campaigns/shared-analysis/:token/verify`) before viewing the read-only report on `SharedAnalysisPage.jsx`.
  - **Dedicated Formatted Print Briefing (`PrintBriefingDocument.jsx`)**: Clicking **Print Briefing** prints an infographic report (`.analysis-print-portal`) styled with PotentPolicy's fonts and colors (`#23272A`, `#C2410C`, `#4A7C59`, `#FDFBF7`) while hiding the sidebar, navbars, action buttons, manager/company details, pagination, and scrollbars. Page 1 pairs the PotentPolicy system logo with the organisation logo alongside SVG metric rings, polarity bars, Final Consultation Decision, and Key Consultation Takeaways; Page 2+ prints departmental alignment cards, all questions, and all user feedback in full, with a repeating `"Powered by PotentPolicy"` footer watermark.
  - **Clean UI & Report Controls**: Excluded Phase-2 action recommendations and deliberation notes cards (retaining standalone **Key Consultation Takeaways**), removed redundant Executive Notes, duplicate analyzed timestamps, and standalone refresh-metrics icon buttons, switched action buttons (`Print Briefing`, `Share`, `Delete`) to flat solid theme colors, added `DELETE /api/campaigns/:id/analysis` for active reports alongside snapshot deletion, fixed dropdown switching between live and recent snapshots, and added themed scrolling for `>5` open-text answers per question.
- **Registration Email OTP & Completion Mail**: Step 1 of Admin registration validates personal email via a 6-digit OTP (`POST /api/auth/request-registration-otp` / `POST /api/auth/verify-registration-otp`) before continuing, and completing registration emails a confirmation notice with the Organisation Code and dashboard link.
- **Stakeholder Email Delivery Toggle & Manual Invites**: New `email_delivery_mode` (`POTENTMAIL` default | `BOTH`) per stakeholder, with separate PotentMail vs real-email delivery statuses (`invite_potentmail_status`, `invite_real_email_status`, `invite_real_email_error`). Campaign invitations and consultation OTPs honour each stakeholder's (or campaign participant's) mode. Admin **Send Invite** appears only for `NOT_REGISTERED` stakeholders; **Send Invite to All (N)** dispatches to every unregistered stakeholder.
- **Stricter Manual Stakeholder Entry**: Stakeholder Category is asked first; Contact Number (10 digits) and Employee/Stakeholder ID are mandatory and unique; Official Work Email must match the registered organisation domain for internal categories (misspelled company domains rejected). For `Customer`, Official Work Email is optional and a general email may be used instead. Redundant "Stakeholder Status" field removed (only Additional Notes remain), a save-lock prevents double-submit false "email already exists" errors, and department/designation show a concise `(Optional)` for external categories.
- **Admin Registration Improvements**: Step 2 asks Address and Postal/ZIP first (both mandatory), then Country → State → City (City is a state-dependent dropdown with diacritics stripped). Step 3 auto-syncs Organisation Size Category to the entered employee count (always locked to the count) and accepts comma-separated **Departments** matching Number of Departments. A browser reload/close prompt protects unsaved registration progress.
- **Campaign Publishing & Lifecycle**: Full-screen overlay while publishing; separate loading state per option in the Restart/Revert modal; Admin table shows full consultation window (Opens/Opened + Closes/Closed). Restarting/reverting a campaign (by a Campaign Manager) emails every active Administrator (`CAMPAIGN_REVERTED_TO_DRAFT`). Manual **Complete** and automatic IST-based completion at the closing date are both supported.
- **Python NLP Microservice (`nlp-service/`)**: Added a dedicated Flask + `vaderSentiment` microservice (`nlp-service/app.py`, port `5001`) that performs HTML/URL/whitespace text cleaning and classifies open-text feedback (`POST /sentiment` and `POST /sentiment/batch`) into `POSITIVE`, `NEGATIVE`, or `NEUTRAL`, integrated with [server/utils/nlp.js](server/utils/nlp.js) and [server/routes/campaigns.js](server/routes/campaigns.js) (`nlpEngine` reporting with automatic JS rule-based fallback if offline).

---

## 5. Implemented Modules & User Flows

### 5.1 Organisation & Administrator Governance
- **4-Step Registration** (`/register`): Personal details & 6-digit email OTP verification (`request-registration-otp` -> `verify-registration-otp`) -> institutional location & domain setup (Address, Postal Code, Country, State, City; numeric postal code and 10-digit phone checks) -> size, structure & comma-separated **Departments** setup (Size category auto-derived from employee count) -> secret 10-character Organisation Code provisioning and completion email with dashboard link. Reloading mid-registration prompts to discard or continue. Newly registered Admins start with an empty personal Department field until configured in Personal Profile.
- **Administrator Dashboard** (`/dashboard`): Central tenant overview, Activity Timeline, Organisation Profile editor (editable domain/details + `Departments` list + monogram, plus unsaved edit navigation guard), Campaign Managers management, Stakeholder Directory, and All Campaigns oversight (Admins can inspect, manage access/ownership, revert, or delete campaigns, while campaign authoring remains restricted to Campaign Managers). Updating Admin email domain syncs `organisations.domain` and `contact_email`; Delete Account **Option 2 (Assign New Admin)** verifies the successor via 24-hour mail link + Org Code + OTP + password creation before logging out and deleting the prior Admin.

### 5.2 Campaign Manager Onboarding & Governance
- **Invitation & Activation** (`/register/manager` or `/activate-manager`): Admins invite managers individually (from configured `Departments` dropdown) or in bulk (`.xlsx`/`.xls`/`.csv` with case-insensitive department canonicalization and aligned 2-paragraph mismatch guidance), resend invitations (7-day expiry), revoke pending invitations, activate/deactivate accounts, or bulk-delete selected/all managers (with two-step Deactivate-All then Delete-All confirmation). During manager account setup, Department is chosen from a dropdown, Contact Number is optional, and personal profile tab switches guard unsaved edits.
- **Name Extraction & Activation Screen**: Displays full name cleanly without leaking email into the name field and omits the secret Organisation Code from the post-activation summary card.

### 5.3 Stakeholder Directory, Verification & Bulk Import
- **Duplicate Checks & Department Canonicalization**: Validates both `email` and `employee_id` on manual add and bulk import. Manual entries select from configured `Departments`; bulk CSV/Excel imports case-insensitively normalize department names against the organisation list, show a 2-paragraph warning breakdown when unmatched departments appear, and update `Import X Stakeholder(s)` to import only eligible matched rows while automatically excluding unmatched records.
- **Manual Entry Rules**: Category first; mandatory 10-digit Contact Number and unique Employee/Stakeholder ID; Official Work Email domain validated against the registered organisation domain (optional for `Customer`, who may supply any email).
- **Email Delivery Toggle, Bulk Delete & Send Invite**: Each stakeholder row has a `PotentMail | Both` toggle (default `PotentMail`). Uploads only save the record; use **Send Invite** (per row, visible for not-registered stakeholders only) or **Send Invite to All** (dispatches exclusively to unregistered stakeholders) to send verification emails. **Delete All** enforces a 2-step Deactivate-All confirmation before permanent deletion.
- **Bulk Conflict Options**: When duplicates exist in a spreadsheet upload, Admins choose whether to **Skip Duplicates** (insert new rows only) or **Update / Overwrite Existing** records; downloadable roster templates include column headers only.
- **Enrollment Verification** (`/verify-stakeholder`): Newly added stakeholders stay `NOT_REGISTERED` until verified via their verification link + Organisation Code (either manually or in batch via **PotentSim**). Admins can manually toggle activation only after enrollment verification (`ACTIVE` <-> `INACTIVE`).

### 5.4 Consultation Campaigns, Peer Permissions & Responses
- **Campaign Wizard**: Builds 1–10 questions across 5 response types (`TEXT`, `RADIO`, `CHECKBOX`, `DROPDOWN`, `RATING`) with type-synced option defaults and distinct choice indicators, sticky top-of-screen validation banners while scrolling, cohort assignment, and continuous local draft auto-saving (`Discard Changes` and unsaved-navigation confirmation modals included).
- **Aligned Action Controls, IST Scheduling & Scheduled Drafts, Date Guards & Deletion Requests**: Consultation creation and editing support exact **Indian Standard Time (IST, UTC+05:30)** start and end date-times (`datetime-local`) and enforce now-or-future scheduling (past dates/times cannot be assigned). Consultations published/launched with a future opening date & time remain in `DRAFT` (`scheduled_launch = TRUE`, invites `PENDING`) until that start time arrives, when they automatically transition to `OPEN` and dispatch invitations. Active (`OPEN`) consultations automatically transition to `CLOSED` once their IST closing date-time passes, and reverting a completed (`CLOSED`) consultation to `DRAFT` clears both schedule fields (`NULL`) and disables **Launch** until all mandatory details (including valid IST dates/times) are filled, reviewed, and saved. `DRAFT` (`Edit`, `Launch`/`Scheduled`, `Delete`), `OPEN` (`Resend Invites`, `Extend Date`, `Complete`, `Delete`), and `CLOSED` (`Analysis`, `Restart / Revert`, `Delete`) each render on one aligned row (`Analysis` is displayed only for completed `CLOSED` consultations). When a Campaign Manager clicks Delete on an active (`OPEN`) or completed (`CLOSED`) campaign, they can optionally provide a reason and send a deletion request email to the Administrator (and any associated co-editor Campaign Managers).
- **Restart / Revert Workflow & Cycle Isolation**: Reverting an already-analyzed `CLOSED` campaign (`analysis_ran_at` present) immediately reverts it to `DRAFT` without a popup while preserving its frozen snapshot as an archived report; reverting an un-analyzed campaign warns that collected responses will be discarded and cannot be analyzed later. Every revert clears `opening_date`, `closing_date`, `published_at`, `analysis_ran_at`, `analysis_notes`, responses, and participant statuses for a fresh cycle, and notifies active Administrators via email.
- **Responses Modal & Analytics**: Paginated response inspection (`15` per page default, `10/15/25/50` selector, numbered page navigation), search filtering, individual or bulk response deletion (owner / permitted editor / Admin), and Campaign Policy Analysis view.

### 5.5 Stakeholder Consultation Portal (OTP-Verified)
- **Link Status Check**: Opening `/participate?code=...&token=...` checks submission status via `GET /api/participate/token/:token`:
  - Already submitted -> displays **`Feedback Already Recorded`**.
  - Not submitted -> pre-fills Consultation Code and keeps the user on the **Stakeholder Consultation Portal**.
- **Email + OTP Challenge**: Stakeholder types their registered email address -> `POST /api/participate/request-otp` sends a 6-digit OTP to PotentMail -> `POST /api/participate/verify-otp` unlocks the questions -> `POST /api/participate/submit/:token` (or `/comments`) validates answers and records `feedback_submissions` + `feedback_answers` + `comments`.

### 5.6 Enterprise Password Reset Flow
- Portal-aware **Forgot Password** modal on `/login` sends a 60-minute single-use link to PotentMail (`/reset-password?token=...` or `/forgot-password`), enforcing live 5-criteria password validation before updating the bcrypt hash.

### 5.7 PotentMail (Corporate Webmail Client)
- Companion React app on port `5174` polling `/api/dev/emails` every 3 seconds.
- Includes sidebar filtering by individual email account (`Accounts`) or `All Inboxes`, live search, automatic reading-pane sync on filter changes, clickable participation/activation/reset hyperlinks, and smart banners for OTP copy, Manager Onboarding, and Password Resets.

### 5.8 PotentSim (Verification & Consultation Simulator)
- Companion React app on port `5175` with two tabs and a global **Organisation Filter**:
  - **Stakeholder Verification & Enrollment**: Live-synced pending/verified stakeholder table with individual verification, custom checkbox selection (`+5`, `+10`, `Select All`), **Verify Selected**, and **Auto-Register All Pending**.
  - **Consultation Bot Engine**: Displays active `OPEN` campaigns (shown immediately after publishing until the closing date), persona tags derived from role/department, response preview drawer, per-participant checkboxes (`Select Pending`, `+5`, `+10`), individual **Submit**, **Simulate Selected**, and **Simulate All Pending**.
  - **Unique, Topic-Aware Feedback**: `personaEngine.js` seeds each answer from the stakeholder's identity (token, name, email, department, designation) plus question text, detects question intent (helpful experience, wait time, frustration, suggestion, overall) and domain (support, safety, communication, hybrid work, general), varies tone/persona (including a critical persona), and de-duplicates open text so no two responses are identical. Optional Gemini mode is supported with offline fallback.

### 5.9 Policy Consultation Analysis (Campaign Manager & Shared View)
- **Scope**: Available directly to Campaign Managers for completed (`CLOSED`) campaigns and recent (`<= 5` days) snapshots. Admins are blocked from unshared consultation feedback, and can view specific reports only when sent a tokenized **Share** link (`/shared-analysis?token=...`) verified with their **Organisation Code** and account **password**.
- **Manual NLP Trigger**: Responses remain `PENDING` until the manager clicks **Get Analysis** (or **Re-run NLP Analysis** inside an active consultation report). Open-text answers are pre-processed and classified by the Python Flask + `vaderSentiment` microservice (`nlp-service/app.py` via `NLP_SERVICE_URL`, with automatic JS rule-based fallback incl. negation handling if offline); ratings are classified by scale position.
- **5-Day Active Window vs Searchable History**: **Consultation Analysis** lists consultations analyzed within the past **5 days** (plus closed campaigns awaiting analysis). Reports performed **more than 5 days ago** move to **Saved Analysis History**, which stays in-tab when inspecting a report, provides a title/code search bar, and preserves each completed cycle's static `COMPLETED` status and dates independently of later reverts.
- **Executive Dashboard, Share, Delete & Print Briefing**: Shows Turnout, Policy Polarity Index, Average Rating, Consensus Status, aggregate sentiment, departmental turnout/alignment, **Final Consultation Decision**, standalone **Key Consultation Takeaways**, and paginated question results (`7` per page with custom-themed scrollboxes for `>5` open-text answers). Flat theme-matched action buttons provide **Print Briefing** (infographic print view with PotentPolicy + organisation logos, SVG metrics, full expanded feedback, and `"Powered by PotentPolicy"` footer watermark), **Share** (recipient email modal), and **Delete** (`DELETE /api/campaigns/:id/analysis` or snapshot deletion).

---

## 6. Role Permissions Matrix

| Capability | Administrator (`ADMIN`) | Campaign Manager (`CAMPAIGN_MANAGER`) | Stakeholder |
|---|:---:|:---:|:---:|
| **Login Portal Restriction** | Admin Portal only | Manager Portal only | No password login |
| **Edit Organisation Profile** | Yes | Read-only | No |
| **Invite, Activate & Bulk-Delete Managers** | Yes | No | No |
| **Add, Import & Bulk-Delete Stakeholders** | Yes | No | No |
| **Create New Campaigns** | No (HTTP 403) | Yes | No |
| **Edit / Open / Close / Resend Own Campaigns** | Reassign / Permissions / Revert only | Yes | No |
| **Edit Peer Manager's Campaign** | Grant/Revoke & Transfer Owner via **Manage Access** | Only if Admin granted permission | No |
| **Inspect & Delete Responses** | View & delete | Owner or Admin-permitted peer | No |
| **Delete Draft Permanently** | Yes | Owner or Admin-permitted peer | No |
| **Archive / Revert Deleted Campaigns** | Archive + Revert + Purge | Archive own/permitted active campaigns; Restart `CLOSED` | No |
| **Send Stakeholder Invites / Set Delivery Mode** | Yes | No | No |
| **Run / View / Share / Delete Policy Analysis** | Shared links only (`/shared-analysis`) | Yes (Run, View, Share, Delete, Print) | No |
| **Submit Consultation Feedback** | No | No | Yes (Code + Email + 6-digit Mail OTP) |

---

## 7. Steps to Run the Project

### Prerequisites
- **Node.js** v18+
- **npm** v9+
- **Python** v3.10+ (with `pip`) for the NLP sentiment microservice

### 1. Install Dependencies
Run from the root `potentpolicy` directory:

```bash
# Root frontend (PotentPolicy :5173)
npm install

# Backend API (:5000)
cd server && npm install && cd ..

# Python NLP microservice (:5001)
pip install -r nlp-service/requirements.txt

# PotentMail webmail (:5174)
cd potentmail && npm install --legacy-peer-deps && cd ..

# PotentSim simulator (:5175)
cd potentsim && npm install && cd ..
```

### 2. Start the Services
Open separate terminals from `potentpolicy`:

```bash
# Terminal 1 — Backend API Server (Port 5000)
npm run server

# Terminal 2 — Python NLP Microservice (Port 5001)
npm run nlp

# Terminal 3 — PotentPolicy Web App (Port 5173)
npm run dev

# Terminal 4 — PotentMail Webmail Client (Port 5174)
npm run mail

# Terminal 5 — PotentSim Verification & Consultation Simulator (Port 5175)
npm run sim
```

### 3. Access URLs

| Service / Page | URL | Description |
|---|---|---|
| **PotentPolicy** | `http://localhost:5173` | Landing page & portals |
| **Role-Isolated Login** | `http://localhost:5173/login` | Administrator vs Campaign Manager sign-in |
| **Organisation Registration** | `http://localhost:5173/register` | 4-step Administrator & institution onboarding |
| **Manager Onboarding** | `http://localhost:5173/register/manager` | Claim Manager invitation via Org Code or link |
| **Stakeholder Verification** | `http://localhost:5173/verify-stakeholder` | Confirm enrollment with Stakeholder ID + Org Code |
| **Consultation Portal** | `http://localhost:5173/participate` | Stakeholder Code + Email + OTP consultation flow |
| **Shared Analysis Portal** | `http://localhost:5173/shared-analysis` | Org Code + Password verified read-only shared analysis report |
| **Admin Transfer Verify** | `http://localhost:5173/verify-admin-transfer` | New Administrator Org Code + OTP + password verification |
| **Password Reset** | `http://localhost:5173/reset-password` | Self-service token-validated password reset |
| **PotentMail** | `http://localhost:5174` | Corporate webmail simulator |
| **PotentSim** | `http://localhost:5175` | Verification & feedback simulation console |
| **API Health Check** | `http://localhost:5000/api/health` | Server & database mode status |
| **Python NLP Health Check** | `http://localhost:5001/health` | Python Flask + `vaderSentiment` service status |

---

## 8. Environment Variables

Configure `server/.env`:

```env
PORT=5000

# Optional PostgreSQL / Supabase URI (falls back to in-memory pg-mem if omitted/offline)
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/postgres

# JWT Secrets
JWT_SECRET=your_jwt_secret
PARTICIPATION_SECRET=your_participation_secret

# Email delivery mode: 'capture' (writes to dev_emails for PotentMail) or 'smtp'
EMAIL_MODE=capture

# Real email delivery for stakeholders set to "Both" (e.g. Gmail App Password)
SMTP_USER=your_gmail_address@gmail.com
SMTP_PASS=your_gmail_app_password
EMAIL_FROM="PotentPolicy" <your_gmail_address@gmail.com>

# Python NLP sentiment microservice (falls back to built-in JS classifier if unreachable)
NLP_SERVICE_URL=http://127.0.0.1:5001/sentiment

# Optional Governance / Dev Flags
ALLOW_PUBLIC_EMAIL_DOMAINS=true
SHOW_COMMENTER_IDENTITY=false
NODE_ENV=development
```

---

## 9. Database Schema Overview

Defined in [`server/migrations/schema.sql`](server/migrations/schema.sql):

```text
├── organisations               # Multi-tenant organisations (org_code, domain, contact_email, primary_departments, profile metadata)
├── users                       # Administrators and Campaign Managers (bcrypt hashes, department, status)
├── user_roles                  # Role mappings (ADMIN, CAMPAIGN_MANAGER, STAKEHOLDER)
├── email_otps                  # 6-digit OTP hashes for registration, email change, and consultation entry
├── password_reset_tokens       # Single-use cryptographic password reset tokens
├── admin_transfer_verifications# 24h verified new-Admin transfer requests (OTP hash, token, pending/verified status)
├── manager_invitations         # Pending/accepted manager invitations with expiry
├── stakeholders                # Institutional stakeholder directory (employee_id, alternate_email, category, email_delivery_mode, invite status columns)
├── campaigns                   # Consultations (code, status lifecycle, scheduled_launch, dates, deletion audit columns, analysis_notes, analysis_ran_at)
├── campaign_analysis_snapshots # Saved NLP analysis reports preserved across restarts/reverts (>5-day history retention)
├── analysis_share_links        # Per-recipient tokenized shared analysis links with 7-day expiry and snapshot payload
├── campaign_edit_permissions   # Admin-granted peer Campaign Manager edit permissions
├── campaign_questions          # Dynamic 5-type questions (TEXT, RADIO, CHECKBOX, DROPDOWN, RATING)
├── campaign_participants       # Assigned cohort snapshot with unique invitation_token & submission_status
├── feedback_submissions        # One submission record per stakeholder per campaign
├── feedback_answers            # Typed answers + sentiment fields linked to feedback_submissions
├── comments                    # Text comment stream & sentiment tracking
├── activity_logs               # Tenant-scoped audit logs
└── dev_emails                  # Captured outbox rendered by PotentMail
```

---

## 10. REST API Reference

### Auth & Profile (`/api/auth`, `/api/organisation`)
- `POST /api/auth/request-registration-otp` / `POST /api/auth/verify-registration-otp`
- `POST /api/auth/register-admin` / `POST /api/auth/verify-otp` / `POST /api/auth/resend-otp`
- `POST /api/auth/login` — Portal-isolated login (`portalRole`: `ADMIN` | `CAMPAIGN_MANAGER`)
- `POST /api/auth/register-manager` — Manager activation via token or Org Code
- `GET /api/auth/me` / `PUT /api/auth/profile` / `DELETE /api/auth/account/manager` / `DELETE /api/auth/admin/delete-organisation`
- `POST /api/auth/profile/request-email-otp` / `POST /api/auth/profile/verify-email-change` (`ADMIN`)
- `POST /api/auth/admin/transfer-and-delete` / `POST /api/auth/admin/create-and-transfer` / `GET|DELETE /api/auth/admin/pending-transfer` / `GET /api/auth/admin/transfer-status/:token` / `POST /api/auth/admin/finalize-transfer-logout` (`ADMIN`)
- `GET /api/auth/verify-admin-transfer/:token` / `POST /api/auth/verify-admin-transfer/verify-otp` / `POST /api/auth/verify-admin-transfer/resend-otp` / `POST /api/auth/verify-admin-transfer`
- `POST /api/auth/forgot-password` / `GET /api/auth/verify-reset-token/:token` / `POST /api/auth/reset-password` / `POST /api/auth/change-password`
- `GET /api/organisation/profile` / `PUT /api/organisation/profile` / `POST /api/organisation/register`

### Members & Directory (`/api/members`)
- `GET /api/members` / `GET /api/members/stats` / `GET /api/members/activity` / `GET /api/members/stakeholders`
- `GET /api/members/managers/invitation/:token` / `POST /api/members/managers/invitation-lookup` / `POST /api/members/managers/activate/:token`
- `POST /api/members/managers` / `POST /api/members/managers/bulk` / `PUT /api/members/managers/:id` / `PATCH /api/members/managers/:id/status`
- `POST /api/members/managers/invitations/:id/resend` / `DELETE /api/members/managers/invitations/:id` / `DELETE /api/members/managers/:id` / `POST /api/members/managers/bulk-delete`
- `POST /api/members/stakeholders` / `POST /api/members/stakeholders/bulk` / `PUT /api/members/stakeholders/:id` / `PATCH /api/members/stakeholders/:id/status`
- `DELETE /api/members/stakeholders/:id` / `POST /api/members/stakeholders/bulk-delete`
- `PATCH /api/members/stakeholders/:id/delivery-mode` / `POST /api/members/stakeholders/:id/send-invite` / `POST /api/members/stakeholders/bulk-send-invite`

### Consultations (`/api/campaigns`)
- `GET /api/campaigns` / `POST /api/campaigns` / `GET /api/campaigns/:id` / `PUT /api/campaigns/:id`
- `PUT /api/campaigns/:id/participants` / `POST /api/campaigns/:id/open` / `POST /api/campaigns/:id/resend-invitations` / `POST /api/campaigns/:id/close`
- `PATCH /api/campaigns/:id/reassign` (`ADMIN`) / `PUT /api/campaigns/:id/edit-permissions` (`ADMIN`)
- `DELETE /api/campaigns/:id` / `POST /api/campaigns/:id/revert-draft` / `DELETE /api/campaigns/:id/permanent`
- `GET /api/campaigns/:id/responses` / `DELETE /api/campaigns/:id/responses/:responseId` / `DELETE /api/campaigns/:id/responses`
- `GET /api/campaigns/:id/analysis` / `POST /api/campaigns/:id/analyze` / `DELETE /api/campaigns/:id/analysis` / `PUT /api/campaigns/:id/analysis-notes` (Campaign Manager, `CLOSED` campaigns)
- `GET /api/campaigns/analysis-snapshots/all` / `DELETE /api/campaigns/analysis-snapshots/:snapshotId`
- `GET /api/campaigns/share-recipients` / `POST /api/campaigns/:id/share-analysis`
- `GET /api/campaigns/shared-analysis/:token` / `POST /api/campaigns/shared-analysis/:token/verify` — Public token-verified analysis access via Org Code + recipient password

### Stakeholder Participation (`/api/participate`)
- `GET /api/participate/token/:token` — Checks token validity & returns `409 alreadySubmitted: true` if already submitted
- `POST /api/participate/request-otp` — Validates consultation code + email, checks duplicate submission, and sends a 6-digit OTP
- `POST /api/participate/verify-otp` — Validates the 6-digit OTP and opens the consultation questions
- `POST /api/participate/submit/:token` — Records dynamic multi-type responses and marks `submission_status = 'SUBMITTED'`
- `POST /api/participate/enter` / `POST /api/participate/comments` / `POST /api/participate/verify-stakeholder`

### Simulator & Mail Dev APIs (`/api/dev`, disabled in `production`)
- `GET /api/dev/emails` / `DELETE /api/dev/emails/:id` / `DELETE /api/dev/emails`
- `GET /api/dev/stakeholder-statuses` / `POST /api/dev/verify-stakeholders-batch`
- `GET /api/dev/campaign-invites`

---

## 11. Automated Testing

```bash
# Build all three frontend apps
npm run build
npm run build:mail
npm run build:sim

# Run linter
npm run lint

# Run Python NLP unit tests & Node.js <-> Python REST integration tests
npm run test:nlp

# Run API integration test suite (requires running backend on port 5000)
npm run test:api
```

---

## 12. Security & Design Decisions

1. **Tenant & Portal Isolation**: Every query filters by `organisation_id`, and `POST /api/auth/login` rejects cross-portal sign-ins between Administrator and Campaign Manager accounts.
2. **Duplicate Submission Protection**: Checked consistently across `campaign_participants.submission_status`, `submitted_at`, `feedback_submissions`, and `comments`.
3. **One-Time Cryptographic Verification**: Passwords and 6-digit OTPs are salted and hashed with `bcryptjs` (`10` rounds), reset tokens expire after 1 hour, and consultation OTPs lock after 5 failed attempts or 10 minutes.
4. **Stakeholder Confidentiality & Audit Integrity**: Comments/answers are decoupled into anonymized viewer responses, while deletion rules preserve historical audit records for previously active consultations unless explicitly purged by an Administrator.

---

<div align="center">

**PotentPolicy** · Structured E-Consultation Platform  
*Built with React 19, Vite, Node.js, Express 5, and PostgreSQL.*

</div>

---

## Copyright Notice & Restrictions

Copyright © 2026 Abhishek Anil Kumar. All rights reserved.

This is a public repository for viewing purposes only. **No permission** is granted 
for anyone to copy, modify, distribute, sub-license, or use this software and code 
in any project, commercial or non-commercial. Unauthorized use or claiming ownership 
of this work constitutes copyright infringement.
