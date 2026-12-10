For **User invite** (`invite`) emails, the available variables are the same as password reset ([identity.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/platform/src/composition/identity.ts#L59-L68), [identity-service.ts](file:///d:/Workspaces/Nabarun-Workspace/one-ngo/packages/platform/src/application/identity/identity-service.ts#L692-L701)):

| Variable | Description |
| --- | --- |
| `{{ url }}` | The one-time set-password / invitation link |
| `{{ organisation }}` | The organisation's name |
| `{{ user.displayName }}` | Recipient's display name (may be empty if unset) |
| `{{ user.email }}` | Recipient's email address |
| `{{ expiresInMinutes }}` | Link expiration time in minutes (`10080`, i.e., 7 days) |