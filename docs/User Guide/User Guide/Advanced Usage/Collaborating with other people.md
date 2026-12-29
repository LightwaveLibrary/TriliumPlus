# Collaborating with other people
When Trilium runs for an organization through TriliumPlus, a note or a whole folder can be worked on together with other people of the organization. Everybody keeps their own private notes; only what is selected for collaboration is visible to the people invited to it.

> [!NOTE]
> This feature needs TriliumPlus, where every person has an account of their own. In any other installation of Trilium, the _Collaborate..._ menu item is not displayed. To publish notes to anybody with a link instead, see <a class="reference-link" href="Sharing.md">Sharing</a>.

<figure class="image image-style-align-center"><img style="aspect-ratio:1020/753;" src="Collaborating with other people_image.png" width="1020" height="753"></figure>

## Inviting people

1.  Right click a note or a folder in the <a class="reference-link" href="../Basic%20Concepts%20and%20Features/UI%20Elements/Note%20Tree.md">Note Tree</a> and select _Collaborate..._. The same item is in the <a class="reference-link" href="../Basic%20Concepts%20and%20Features/UI%20Elements/Note%20menu.md">Note menu</a>.
2.  Select the access of each person:
    *   _Read and comment_ lets them read the notes and write comments, but not change anything.
    *   _Read and write_ lets them also change, add, move and delete notes.
3.  Press _Invite_.

Each person receives an email with a link to accept or decline. If no email server is set up, the dialog displays the link so that it can be passed on. Open invitations are also listed on the _Account and security_ page.

Everything inside the folder is included, as well as the notes added to it later.

## Staying out of the list of people

Everybody in the organization is listed in the _Collaborate..._ dialog. To not be listed, open _Account and security_ from the main menu, untick _Show me in the list of people to share notes with_ and press _Save_.

From then on, nobody can send that person new invitations. Notes they already share, and invitations they have already received, stay as they are, and they can still invite others. Administrators continue to see every account.

## Accepting an invitation

After accepting, the note or folder appears in blue at the top level of the person's own notes, with a <span class="tn-icon bx bx-group"></span> icon after its title. This is how shared items are told apart from personal ones. The person can move it elsewhere in their tree or change its color, without any effect on the others.

## Working together

*   Changes reach the others within a few seconds, while they have Trilium open. Otherwise, they arrive the next time they open it.
*   The notes display a _Shared with people_ badge next to their title. It opens the comments and the list of people.
*   When two people change the same note at the same time, the version saved last is kept. The other one is not lost: it can be found in the <a class="reference-link" href="../Basic%20Concepts%20and%20Features/Notes/Note%20Revisions.md">Note Revisions</a>.

## Being told of changes

When others add, change or delete shared notes, each person is told in two ways:

*   A notification on the bell, described in <a class="reference-link" href="../Basic%20Concepts%20and%20Features/Notifications.md">Notifications</a>. Clicking it opens the note, or the shared folder when several notes in it changed.
*   An email, if an email server is set up.

Both list every note that changed and who changed it. There is at most one notification and one email an hour: what changes in the meantime is in the next one. The first change is told after about five minutes, so that it covers the whole edit. Nobody is told of their own changes, and new comments are not included.

To turn them off:

*   For the bell, open the _Notifications_ page of the settings and turn off _Changes to shared notes_.
*   For the emails, open _Account and security_ from the main menu, untick _Email me when others change notes I share_ and press _Save_.

## Comments

<figure class="image image-style-align-center"><img style="aspect-ratio:1280/430;" src="1_Collaborating with other people_image.png" width="1280" height="430"></figure>

Everybody who has access to a note can comment on it, including the people who can only read it. The comments are in the _Comments_ tab of the <a class="reference-link" href="../Basic%20Concepts%20and%20Features/UI%20Elements/Right%20Sidebar.md">Right Sidebar</a>, and each note has its own.

*   To send a comment, write it and press _Comment_ or <kbd>Ctrl</kbd>+<kbd>Enter</kbd>.
*   To delete a comment, press the <span class="tn-icon bx bx-trash"></span> button next to it. People can delete their own comments, and the owner can delete any.

## Changing the access or stopping

Select _Collaborate..._ again to invite more people, to change the access of a person, or to set it to _No access_.

*   _Stop collaborating..._ removes the notes from everybody else. The owner keeps them, with all the changes.
*   _Leave..._ is displayed to the people who were invited. It removes the notes from their tree only.

## Limitations

*   Only people who already have an account in the organization, and who are listed, can be invited.
*   <a class="reference-link" href="../Basic%20Concepts%20and%20Features/Notes/Protected%20Notes.md">Protected Notes</a> are not shared, as the others would not be able to decrypt them.
*   Attributes that run scripts, reminders and the ones for public <a class="reference-link" href="Sharing.md">Sharing</a> stay with the person who set them.
*   A script that was written or changed by somebody else needs the approval of an administrator before it runs, see <a class="reference-link" href="../Scripting/Security.md">Security</a>.
*   In a synced desktop app, the comments are not available. See <a class="reference-link" href="../Installation%20%26%20Setup/Synchronization.md">Synchronization</a>.
*   A folder that contains something already used for collaboration cannot be shared as a whole.