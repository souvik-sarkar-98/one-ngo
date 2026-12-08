Ran list repository structure
Ran search for password reset files · Exited with code 1
Ran search for message template files · Exited with code 1
Ran search for builder files
Ran search password reset in codebase
Ran search message templates in codebase
Analyzed identity.ts:L1-120
Analyzed identity-service.ts:L795-860
Analyzed password-link-email.ts:L1-25
Analyzed administration-service.ts:L255-310
Ran search sendSystemEmail usage

Error: API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-hydrogen-medium on the server: UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen-medium on the server (Error ID: 0e76a564-c93d-46a7-aa3c-57c1fa8ed8ff-19-2010)

Error: API error (attempt 2): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-hydrogen-medium on the server: UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen-medium on the server (Error ID: 0e76a564-c93d-46a7-aa3c-57c1fa8ed8ff-20-2010)

Analyzed notification-service.ts:L230-330
Ran list builder web components
Ran search admin settings email templates UI
Ran find template rendering functions
Ran find message template schema and UI
Analyzed template-preview.ts:L1-120
Analyzed template.ts:L1-36
Ran find template schema and locale files
Analyzed template.schema.json:L1-33
Analyzed builder.routes.ts:L1-17
Ran check password reset TTL in identity service
Analyzed administration-service.ts:L310-370
Analyzed identity-service.ts:L675-705

Error: API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-hydrogen-medium on the server: UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen-medium on the server (Error ID: 0e76a564-c93d-46a7-aa3c-57c1fa8ed8ff-39-2010)

Analyzed settings.screen.ts:L40-80
Ran check UI labels in locale files
Ran check emailsTitle label in en.admin.json

Error: API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-hydrogen-medium on the server: UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen-medium on the server (Error ID: 0e76a564-c93d-46a7-aa3c-57c1fa8ed8ff-45-2010)

You can set up a custom password reset email using a **Message template** in **Builder** and then link it in **Admin Settings**.

### 1. Create and publish the message template in Builder
1. Open **Builder** → **Templates** → **New message template** (defined by [template.schema.json](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/product/schemas/template.schema.json)).
2. Fill in the template fields:
   - **Key**: A stable identifier (lowercase start, e.g. `custom_password_reset`).
   - **Label**: Display name shown to admins in Settings (e.g. `Custom password reset`).
   - **Kind**: Keep as `message` (do not choose `document`, as document templates are excluded from email choices).
   - **Subject**: Required (max 200 chars). Supports `{{ ... }}` variables.
   - **Body**: Required plain-text message (used as the plain-text part of the email, or the full email if **HTML** is empty). Supports `{{ ... }}` variables.
   - **HTML** *(optional)*: Rich HTML email body. Placeholder values are automatically HTML-escaped and sanitized.
3. **Publish** the template. Only published `message` templates can be selected in Settings.

---

### 2. Available variables (`{{ ... }}`)
Placeholders use double curly braces `{{ expression }}` ([template.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/platform/src/runtime/expressions/template.ts#L4-L27)). For `password_reset` emails, the following variables are available in scope ([identity.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/platform/src/composition/identity.ts#L59-L68), [identity-service.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/platform/src/application/identity/identity-service.ts#L821-L831)):

| Variable | Description |
| --- | --- |
| `{{ url }}` | The one-time password reset URL |
| `{{ organisation }}` | The organisation's name |
| `{{ user.displayName }}` | Recipient's display name (may be empty if unset) |
| `{{ user.email }}` | Recipient's email address |
| `{{ expiresInMinutes }}` | Link expiration time in minutes (`30` for password reset) |

#### Example template
- **Subject**:
  ```text
  Reset your {{ organisation }} password
  ```
- **Body**:
  ```text
  Hi {{ user.displayName || user.email }},

  We received a request to reset your password for {{ organisation }}.
  Use the link below within {{ expiresInMinutes }} minutes to choose a new password:

  {{ url }}

  If you did not request this, you can safely ignore this email.
  ```
- **HTML** *(optional)*:
  ```html
  <p>Hi {{ user.displayName || user.email }},</p>
  <p>We received a request to reset your password for <strong>{{ organisation }}</strong>.</p>
  <p><a href="{{ url }}">Reset your password</a> (expires in {{ expiresInMinutes }} minutes).</p>
  <p>If you did not request this, you can safely ignore this email.</p>
  ```

---

### 3. Assign the template in Admin Settings
1. Go to **Admin → Settings** → **Sign-in emails** ([settings.screen.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/apps/onengo/web/src/app/admin/settings/settings.screen.ts#L53-L61)).
2. Under **Password reset link**, choose your published message template and click **Save**.
3. Ensure a **Mail** connector is configured in the **Mail** section above it so emails can be delivered.

> [!NOTE]
> If the selected template is ever unpublished or contains an invalid placeholder expression, the system automatically falls back to the default password reset wording and records an `auth.email_template_fallback` audit event ([notification-service.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/platform/src/application/notifications/notification-service.ts#L247-L258)).

---

### 4. Optional: Multi-language translations
If your organisation supports multiple languages, you can add per-locale overrides in **Builder → Translations** using these keys ([notification-service.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/platform/src/application/notifications/notification-service.ts#L278-L287)):
- `template.<key>.subject`
- `template.<key>.body`
- `template.<key>.html`