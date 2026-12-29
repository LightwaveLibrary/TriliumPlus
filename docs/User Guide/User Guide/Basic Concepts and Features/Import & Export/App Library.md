# App Library
The App Library is a public collection of applications that people made in Trilium, such as trackers and calculators, and share for free. An application is a note, or a group of notes, that you import into your own notes.

You can also browse the library on [its website](https://lightwavelibrary.github.io/triliumplus-library/).

> [!WARNING]
> You use the applications at your own risk. They are made by their authors, and their scripts run with your access: a harmful application could read, change or delete your notes. Consider making a [backup](../../Installation%20%26%20Setup/Backup.md) first.

## Importing an application

1.  In the <a class="reference-link" href="../UI%20Elements/Note%20Tree.md">Note Tree</a>, right click the note that should contain the application and select _Import into note_.
2.  In the _Import from_ section, select <span class="tn-icon bx bx-store"></span> _App Library_.
3.  Select an application. Applications are grouped into _Themes_ (which includes icon packs), _Utilities_ and _Misc_; the buttons below the search box show one category at a time. The card of an application shows who made it, whether it uses JavaScript and whether it is not reviewed yet.
4.  Select _Import app_, read the warning and confirm it.

What the import does depends on the scripts of the application:

*   _No JavaScript_: the application is imported with [safe import](../Active%20content.md), so any script in it is disabled.
*   _Uses JavaScript_: its scripts run in your browser.
*   _Needs server scripts_: it also uses [backend scripts](../../Scripting/Backend%20scripts.md), which are off by default. It does not fully work until an administrator turns them on.

An application downloaded from the website as a `.zip` can also be imported through _Files & other formats_. If it uses JavaScript, turn off _Safe import_ under _Options_; Trilium then asks for a confirmation before importing it.

## Sharing an application

1.  Remove your own notes and personal data from the application.
2.  In the <a class="reference-link" href="../UI%20Elements/Note%20Tree.md">Note Tree</a>, right click its main note, select _Export_ and then _Text as HTML_ under _This note & subnotes_.
3.  On the website of the library, select _Share your app_ and fill in the form, including the category of the application. This requires a free GitHub account.

Everything in the form is public, including the `.zip` file and the optional contact email. To update an application, send the form again with the same name and from the same account.