# Security Policy

This policy covers TriliumPlus: the sign-in gateway, the container image, the Virtualmin recipe, and the copy of Trilium Notes that they run. TriliumPlus is an independent project and is not run by the Trilium team.

## Supported Versions

Only the latest [TriliumPlus release](https://github.com/LightwaveLibrary/triliumplus/releases) is supported. Fixes ship in the next release and are not backported to older ones.

## Reporting a Vulnerability

**Please report vulnerabilities privately through [this repository's security advisories](https://github.com/LightwaveLibrary/triliumplus/security/advisories/new).** Do not open a public issue or pull request for one.

Before you report:

- Reproduce the problem on the latest release. A finding based only on reading the code is not enough.
- Check it against the [trust model](#trust-model) and the [scope](#scope) below.
- Send one report per root cause. If the same missing check affects several pages, list them all in one report.
- If you used an AI tool or a scanner, verify the result yourself first.

Please include:

- The TriliumPlus version, how it is installed (Docker, Podman, Virtualmin, from source) and any settings you changed
- What the attacker has at the start: no account, a member account, an administrator account, a file the user imports, and so on
- Steps to reproduce or a proof of concept
- What the attacker gains
- A suggested fix, if you have one

### Problems in Trilium itself

If the problem also happens in plain Trilium, without TriliumPlus, the fix belongs in Trilium. Report it to the Trilium team too, under [their own security policy](https://github.com/TriliumNext/Trilium/security/policy). Still report it here if it affects people who use TriliumPlus.

## Trust Model

TriliumPlus serves many people from one server. The gateway signs each person in and starts a separate Trilium, with its own database, for each of them. The main security boundaries lie between signed-out visitors and everyone else, between one person's notes and another's, and between the roles.

| Who | Trusted with |
| --- | --- |
| Whoever runs the server | Everything in `/data`: the accounts, the encryption key and every person's notes, except the content of protected notes |
| The owner | All accounts and roles, the two-step sign-in policy and the email server |
| Administrators | Member accounts. They can create a password reset link for a member and reset the member's two-step sign-in, so a dishonest administrator could sign in as that member. Both actions are logged |
| Members | Their own notes and account only |
| Signed-out visitors | Nothing beyond the sign-in page and an invite or reset link that they were given |

Files that a person imports, web pages that they embed, and other websites open in their browser are not trusted either.

## Scope

### In Scope

- Reaching any note, API or shared page without signing in
- Reading or changing another person's notes, including through their Trilium's local port
- Reading `gateway.db`, `secret.key` or another person's files from a member account while backend scripting and the SQL console are off
- Bypassing the password, two-step sign-in, a disabled account or the sign-in attempt limits
- A member acting as an administrator, or an administrator doing what only the owner can
- Guessing, reusing or leaking an invite link, reset link, session or sign-in code
- Reaching a route that the gateway closes, such as Trilium's own logins, ETAPI or sync
- Changing something from another website (CSRF), or running script on a gateway page
- Script that runs in the notes app from content the user did not author, such as an imported file
- Reading the title or content of a protected note without a protected session
- Denial of service by a signed-out visitor

### Out of Scope

- **What the server's operator can do.** They control the machine and its files.
- **What an administrator can do to members** through the actions in the trust model above.
- **Backend scripting or the SQL console, once turned on.** They run with the gateway's own access, and [the gateway README](./apps/gateway/README.md#backend-scripting-and-the-sql-console) warns that anyone who has them can read everyone's notes. Using either while it is turned off is in scope.
- **Scripts and HTML that people put in their own notes.** Trilium supports this by design, as long as the effect stays within that person's own notes and session.
- **The setup page on a new server.** The first person to open it becomes the owner. Set `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD`, or finish the setup before exposing the server.
- **Details of protected notes other than their title and content**, for the person who owns them. Protection doesn't hide that a note exists, its place in the tree, its type, dates or attributes.
- **Slowing down your own notes**, for example with very large ones.
- **A vulnerable dependency or base image** that can't be exploited through TriliumPlus.

## Disclosure

Please keep the details private until a fix is released and an advisory is published. Advisories credit the reporter unless they prefer to remain anonymous.

To hear about new releases, watch this repository on GitHub and select the releases.
