# TriliumPlus

**[Trilium Notes](https://github.com/TriliumNext/Trilium) for a whole organization.** One server, one address, a private notebook for every person, and shared folders for the work they do together.

Trilium is a free, open-source app for building large personal knowledge bases, and it is made for one person per server. TriliumPlus puts a sign-in gateway in front of it: each person signs in with their own account and gets their own Trilium with their own database, and administrators manage everyone from one place.

TriliumPlus is an independent project based on Trilium. It is not an official Trilium product, and the Trilium team doesn't run or support it.

<img src="./docs/triliumplus/collaboration.png" alt="A planting plan in a shared folder, which is blue in the note tree, with comments from two other people beside it" width="800">

[What's new](#whats-new) · [Quick start](#quick-start) · [Install on a server](#install-on-a-server) · [Roles](#roles) · [Differences from Trilium](#differences-from-trilium) · [Configuration](#configuration) · [Development](#development)

## What's new

### Work on notes together

Right-click a note or a folder, choose **Collaborate...** and pick who can **read and comment** or **read and write**. Each person gets an email with a link to accept or decline. What they accept appears in blue among their own notes, and everything else stays private.

- Changes reach the others within a few seconds while they have TriliumPlus open, or the next time they open it.
- Everyone with access can comment, including people who can only read.
- You can change someone's access or stop sharing at any time. You keep the notes with all the changes.

This is not live co-editing. If two people change the same note at the same time, the version saved last is kept and the other goes to the note's revisions. Read [how collaborating works](./docs/User%20Guide/User%20Guide/Advanced%20Usage/Collaborating%20with%20other%20people.md) and its [limits](#differences-from-trilium).

### Paint picture book pages

Illustration is a new note type for drawing on a tablet with a pencil, or with a mouse. It has pencil, watercolor, gouache and ink brushes, layers, and shapes you can bend after drawing them. Pages come in four print sizes with bleed, and export as PNG at 300 dpi, SVG or a drawing file that keeps every layer.

<img src="./docs/User%20Guide/User%20Guide/Note%20Types/Illustration_Illustration.webp" alt="An Illustration note with a painted house on a hill, the brushes on the left, and colors and layers on the right" width="800">

A four-minute tutorial video is built in, under **Watch the tutorial** below the tools. Illustration is still in beta. The [Illustration guide](./docs/User%20Guide/User%20Guide/Note%20Types/Illustration.md) covers every tool.

### Add apps from the App Library

The [App Library](https://lightwavelibrary.github.io/triliumplus-library/) is a public collection of small apps that live inside your notes. To add one, right-click a note, choose **Import into note** and pick **App Library**. The first three are:

- **Bindery** arranges notes as shelves, books, chapters and pages that you can search and print.
- **Glucose Tracker** logs blood glucose readings and shows averages. It doesn't give medical advice.
- **Peptide Calculator** works out how much to draw and which syringe size to use. It is not medical advice.

<img src="./docs/triliumplus/bindery.png" alt="The Bindery app, with books on shelves named Start here and Home" width="800">

Anyone with a GitHub account can [share an app](https://lightwavelibrary.github.io/triliumplus-library/).

**Use library apps at your own risk.** They are made by their authors and come with no guarantee. An app that uses JavaScript runs with your access, so a harmful one could read, change or delete your notes. Back up first, and read the [App Library guide](./docs/User%20Guide/User%20Guide/Basic%20Concepts%20and%20Features/Import%20%26%20Export/App%20Library.md).

The [releases page](https://github.com/LightwaveLibrary/triliumplus/releases) lists the changes in every version.

## What TriliumPlus adds

<img src="./docs/triliumplus/users.png" alt="The TriliumPlus admin page, with an invite form and a list of users with their roles, last sign-in and actions" width="800">

- **Separate accounts.** People join by a one-time invite link that lasts 72 hours. There is no open sign-up.
- **Private notes for each person.** Everyone has their own Trilium process and their own database. Members can open only their own notes and the ones shared with them, and the admin pages don't show note content.
- **Shared notes and folders.** People share what they choose with others on the same server, to read or to edit, and discuss it in comments.
- **Two-step sign-in.** People confirm with an authenticator app, an emailed code or a recovery code. It is required for everyone by default; the owner can limit it to administrators or make it optional.
- **User management.** Administrators can invite, disable and delete people, and reset their passwords and two-step sign-in. Deleting someone moves their notes to a `deleted` folder on the server instead of erasing them.
- **Usage insights.** See who is active, who has gone quiet, and how many notes and how much storage each person has. The table downloads as CSV.
- **Sign-in and admin log.** Sign-ins, failed attempts and admin actions are kept for 90 days.
- **Email.** With a mail server set up, TriliumPlus emails invites, reset links, invitations to shared notes, sign-in codes and security notices. Without one, people copy the links and send them themselves.
- **A user limit.** 50 accounts by default; change it with `MAX_USERS`.

<img src="./docs/triliumplus/insights.png" alt="The usage insights page, with totals, a chart of people active each day and a table of activity per user" width="800">

### What each person gets

Inside their account, everyone has the full Trilium web app:

- A note tree of any depth, where one note can appear in [several places](https://docs.triliumnotes.org/user-guide/concepts/notes/cloning)
- A rich text editor with tables, images, math and [Markdown shortcuts](https://docs.triliumnotes.org/user-guide/note-types/text/markdown-formatting), plus [code notes](https://docs.triliumnotes.org/user-guide/note-types/code) with syntax highlighting
- Canvas drawings, handwriting, mind maps, [relation maps](https://docs.triliumnotes.org/user-guide/note-types/relation-map) and [geo maps](https://docs.triliumnotes.org/user-guide/collections/geomap)
- Full-text search, [attributes](https://docs.triliumnotes.org/user-guide/advanced-usage/attributes) and [note revisions](https://docs.triliumnotes.org/user-guide/concepts/notes/note-revisions)
- [Protected notes](https://docs.triliumnotes.org/user-guide/concepts/notes/protected-notes), encrypted with a password of their own
- A [mobile layout](https://docs.triliumnotes.org/user-guide/setup/mobile-frontend) for phones and tablets

The [Trilium documentation](https://docs.triliumnotes.org/) covers all of this, and pressing `F1` in the app opens the same help.

## Quick start

To try it on your own computer with Docker (or Podman, with `podman` in place of `docker`):

```bash
docker run -d --name triliumplus -p 127.0.0.1:8080:8080 -v triliumplus:/data \
  -e PUBLIC_URL=http://localhost:8080 \
  docker.io/texasman35/triliumplus:latest
```

1. Open http://localhost:8080 and create the administrator account. The first person to open a new server becomes its owner.
2. Set up two-step sign-in with an authenticator app, and save the recovery codes.
3. Open **Organization admin** from Trilium's main menu, enter a colleague's email and choose **Create invite**.
4. Send them the link. They choose a password, set up two-step sign-in and land in their own empty notebook.

The image is built for `amd64`. The [`docker-compose.yml`](./docker-compose.yml) in this repository comes from Trilium and starts the single-user app, not TriliumPlus.

## Install on a server

Put TriliumPlus behind a reverse proxy that handles HTTPS and passes WebSocket connections. Set the administrator up front, so that a stranger can't reach the setup page first:

```yaml
services:
  triliumplus:
    image: docker.io/texasman35/triliumplus:latest
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:8080"
    volumes:
      - triliumplus:/data
    environment:
      PUBLIC_URL: https://notes.example.org
      INITIAL_ADMIN_EMAIL: it@example.org
      INITIAL_ADMIN_PASSWORD: change-this-long-passphrase   # 12 characters or more
      MAX_USERS: "50"

volumes:
  triliumplus:
```

**Virtualmin:** [`apps/gateway/virtualmin/triliumplus.json`](./apps/gateway/virtualmin/triliumplus.json) is a ready-made recipe for rootless Podman. Follow the [Virtualmin steps](./apps/gateway/README.md#installing-on-virtualmin-rootless-podman).

**Memory:** plan for about 1 GB free to start with. Each person's Trilium uses about 130 MB while they are signed in and active, and stops after 30 minutes without traffic. An open desktop app that syncs keeps it running.

**Backups:** everything is in `/data`: the accounts, each person's notes under `users/`, the shared notes and comments, and the key that encrypts stored secrets. Stop the container, copy the whole folder, and start it again. If you set `SECRET_KEY` yourself, keep a copy of it too.

**Updates:** back up first, then pull the new image and recreate the container with the same volume and settings. Reload any page that was open. The [releases](https://github.com/LightwaveLibrary/triliumplus/releases) list each version, and **About Trilium Notes** in the app's menu shows the one you have installed.

## Roles

| | Member | Administrator | Owner |
| --- | :---: | :---: | :---: |
| Use their own private notes | ✓ | ✓ | ✓ |
| Share their notes and comment on shared ones | ✓ | ✓ | ✓ |
| Invite, disable, reset and delete members | | ✓ | ✓ |
| See usage insights and the log | | ✓ | ✓ |
| Make or remove administrators | | | ✓ |
| Set the two-step sign-in policy and email server | | | ✓ |

The owner is the account created first, and there is one per server.

## Differences from Trilium

TriliumPlus gives each person a separate notebook and copies shared notes between them. Consider these before you choose it:

- **Shared notes have limits.** Only people with an account on your server can be invited, and when two people edit a note at once, the last save wins. Protected notes aren't shared. A folder that already contains a shared note can't be shared as a whole.
- **People can see who else has an account.** The **Collaborate...** window lists everyone's name and email address.
- **No public share links.** Every page needs a sign-in, so Trilium's note sharing can't reach the public.
- **The desktop app needs a connection of its own.** Each person can sync the Trilium desktop app with their notes, see [Syncing the desktop app](./apps/gateway/README.md#syncing-the-desktop-app). It was tested on Linux, Windows and Intel Macs, but not on Macs with Apple silicon or with the mobile apps. The web clipper and the ETAPI REST API are turned off, because they sign in without the gateway.
- **Backend scripts are off until each person turns them on.** They then run only on that person's notes, and suspicious ones wait for an administrator. See [Backend scripts](./apps/gateway/README.md#backend-scripts).

Whoever runs the server can read the files in `/data`, as with any self-hosted app. Protected notes stay encrypted there.

### Moving from Trilium

1. In your current Trilium, right-click the top note, choose **Export**, and pick **This note & all descendants** and the HTML format.
2. Sign in to TriliumPlus, right-click the note to import under, choose **Import** and select the ZIP file.

The notes belong to whoever imports them, so each person imports their own.

## Configuration

These are the settings most servers need. The [gateway README](./apps/gateway/README.md#running-it) lists all of them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBLIC_URL` | from the request | The site's address, used in invite and reset links |
| `INITIAL_ADMIN_EMAIL`, `INITIAL_ADMIN_PASSWORD` | | Creates the owner on an empty server |
| `MAX_USERS` | `50` | Most accounts allowed, counting disabled accounts and pending invites; `0` for no limit |
| `MFA_POLICY` | `all` | Who must use two-step sign-in: `all`, `admins` or `optional` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | | Mail server |
| `SECRET_KEY` | generated in `/data` | Encrypts stored secrets; don't change it after setup |
| `IDLE_MINUTES` | `30` | Stops a person's Trilium after this long without traffic |

The owner can also set the two-step policy and mail server in the app, under **Organization admin**, **Settings**. A value set by a variable is read-only there.

## How it works

```
browser ──> gateway (:8080) ──> Trilium for user 1 (own process and database)
                            ──> Trilium for user 2 (own process and database)
```

The gateway in [`apps/gateway`](./apps/gateway) handles accounts, sign-in and the admin pages, starts a Trilium for each person who signs in, and passes their traffic to it. It also keeps the shared notes and comments, and passes changes between the people who share them. Requests from anyone signed out never reach a Trilium. The rest of this repository is Trilium itself, currently version 0.109.0.

## Development

You need Node.js 22.18 or later and pnpm.

```bash
git clone https://github.com/LightwaveLibrary/triliumplus.git
cd triliumplus
pnpm install
pnpm server:build     # builds the Trilium that the gateway starts for each user
pnpm gateway:start    # http://localhost:8080
pnpm gateway:test
```

Pushing a tag such as `plus-v0.1.0` tests the gateway and publishes the image. See the [gateway README](./apps/gateway/README.md) for how it is built, and Trilium's [developer guide](./docs/Developer%20Guide/Developer%20Guide) for the rest of the code.

Report problems with accounts, sign-in, the admin pages or installation in [this repository's issues](https://github.com/LightwaveLibrary/triliumplus/issues). Report security problems privately, as the [security policy](./SECURITY.md) describes. If a problem also happens in plain Trilium, report it to [the Trilium project](https://github.com/TriliumNext/Trilium/issues).

## Credits

TriliumPlus is an independent project built on [Trilium Notes](https://github.com/TriliumNext/Trilium) and is not run by the Trilium team. The notes app is their work. To support it, sponsor its main developer, [Elian Doran](https://github.com/sponsors/eliandoran), or [help translate it](https://hosted.weblate.org/engage/trilium/).

The Trilium project thanks:

* [zadam](https://github.com/zadam) for the original concept and implementation of the application.
* [Sarah Hussein](https://github.com/Sarah-Hussein) for designing the application icon.
* [nriver](https://github.com/nriver) for his work on internationalization.
* [Thomas Frei](https://github.com/thfrei) for his original work on the Canvas.
* [antoniotejada](https://github.com/nriver) for the original syntax highlight widget.
* [Tabler Icons](https://tabler.io/icons) for the system tray icons.
*   The application icons in the import dialog are from:
    *   [Material Design Icons](https://pictogrammers.com/library/mdi/) for OneNote, Google Keep, Evernote.
    *   [Font Awesome](https://fontawesome.com/) for Notion, Obsidian.
    *   [SVGicons.com](https://svgicons.com/icon/187676/anytype) for Anytype.
*  The LLM provider icons are from [Lobe Icons](https://lobehub.com/icons).

Trilium would not be possible without the technologies behind it:

* [CKEditor 5](https://github.com/ckeditor/ckeditor5) - the visual editor behind text notes.
* [CodeMirror](https://github.com/codemirror/CodeMirror) - code editor with support for huge amount of languages.
* [Mermaid](https://github.com/mermaid-js/mermaid) - renders the diagrams of Mermaid notes; its parsers are the model for their syntax highlighting.
* [codemirror-lang-mermaid](https://github.com/inspirnathan/codemirror-lang-mermaid) - the base of the Mermaid syntax highlighting.
* [Excalidraw](https://github.com/excalidraw/excalidraw) - the infinite whiteboard used in Canvas notes.
* [Mind Elixir](https://github.com/SSShooter/mind-elixir-core) - providing the mind map functionality.
* [Leaflet](https://github.com/Leaflet/Leaflet) - for rendering geographical maps.
* [Tabulator](https://github.com/olifolkerd/tabulator) - for the interactive table used in collections.
* [FancyTree](https://github.com/mar10/fancytree) - feature-rich tree library without real competition.

## License

Copyright 2017-2025 zadam, Elian Doran, and other contributors

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.
