For **Sign-in code** (`sign_in_code`) emails, the following variables are available in `{{ ... }}` placeholders ([identity.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/platform/src/composition/identity.ts#L43-L54)):

| Variable | Description |
| --- | --- |
| `{{ code }}` | The one-time sign-in code |
| `{{ organisation }}` | The organisation's name |
| `{{ user.displayName }}` | Recipient's display name (may be empty if unset) |
| `{{ user.email }}` | Recipient's email address |
| `{{ expiresInMinutes }}` | Code expiration time in minutes |