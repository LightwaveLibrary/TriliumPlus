# Security
Starting with v0.104.0, some features in Trilium are intentionally disabled in order to reduce the attack surface:

*   <a class="reference-link" href="Backend%20scripts.md">Backend scripts</a>, which can run processes on the server, access the file system or bypass security measures.
*   <a class="reference-link" href="../Advanced%20Usage/Database/Manually%20altering%20the%20database/SQL%20Console.md">SQL Console</a>, which can be used to exfiltrate important data such as the document secret or cause irreparable damage to the database.
*   <a class="reference-link" href="../Installation%20%26%20Setup/Desktop%20Installation/Network%20Access.md">Network Access</a> for the <a class="reference-link" href="../Installation%20%26%20Setup/Desktop%20Installation.md">Desktop Installation</a>.

To activate any of them, there are three variants:

*   For the desktop app, go to <a class="reference-link" href="../Basic%20Concepts%20and%20Features/UI%20Elements/Options.md">Options</a> → _Security_ and toggle the desired option.
    *   This will prompt a system dialog confirming the change. Note that scripts could potentially call this confirmation dialog as well, make sure to accept it only if enabling any of these features is required.
    *   The settings page will be available for the server-side as well, but the options need to be manually toggled using the other mechanisms described here.
    *   This works by setting a separate configuration file in the <a class="reference-link" href="../Installation%20%26%20Setup/Data%20directory.md">Data directory</a>.
*   In [config.ini](../Advanced%20Usage/Configuration%20\(config.ini%20or%20environment%20variables\).md), set the corresponding option under the `Security` group.
*   Or use environment variables (e.g. `TRILIUM_SECURITY_BACKEND_SCRIPTING_ENABLED=true`).

## In TriliumPlus

When Trilium runs for an organization through TriliumPlus, the Trilium of each person is kept apart from the others. The scripts of one person can read and change the notes of that person, but not the notes of anybody else. The options above do not apply; instead, each person decides for their own notes:

1.  Open _Account and security_ from the main menu.
2.  Under _Server scripts_, tick _Run server scripts in my notes_ and press _Save_.
3.  Reload Trilium.

The switch is missing if the administrators turned server scripts on or off for everybody, or if the server is not able to keep people apart. The page displays the reason.

### Scripts that need an approval

Each backend script is checked before it runs. If the check finds something suspicious, such as access to the network, to files of the server or to passwords, the script does not run and a message says so. The administrators receive an email with what was found and can read the code. Once one of them approves it, the script runs the next time it is started.

*   An approval is only for the exact code that was approved. A script that is changed afterwards is checked again.
*   The decisions are listed under _Server scripts_ on the _Account and security_ page.
*   Frontend scripts run in the browser and are not checked, except for code that another person wrote or changed in a note used for <a class="reference-link" href="../Advanced%20Usage/Collaborating%20with%20other%20people.md">Collaborating with other people</a>. Such code always needs an approval.
*   Scripts are checked when they run in TriliumPlus, including the ones that arrive by <a class="reference-link" href="../Installation%20%26%20Setup/Synchronization.md">Synchronization</a> from a desktop app. The desktop app itself checks nothing. Leave backend scripts off there if other people can change scripts in your notes.

> [!WARNING]
> The check looks for known risks and is not able to prove that a script is harmless. Only run scripts from people you trust, as a script can read all your own notes and send them elsewhere.