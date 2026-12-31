/** The website of the public library, whose `index.json` lists the apps. */
export const APP_LIBRARY_URL = "https://lightwavelibrary.github.io/triliumplus-library/";

/** What the checks of the library found: no scripts, browser scripts, or also server scripts. */
export type AppScripts = "none" | "frontend" | "backend";

/** The categories of the library, in the order they are shown. */
export const APP_CATEGORIES = [ "themes", "utilities", "misc" ] as const;
export type AppCategory = (typeof APP_CATEGORIES)[number];

export interface LibraryApp {
    id: string;
    name: string;
    description: string;
    category: AppCategory;
    author: string;
    contact: string | null;
    scripts: AppScripts;
    /** Whether a maintainer of the library looked at the app before it was listed. */
    reviewed: boolean;
    icon: string | null;
    /** The path of the zip, relative to {@link APP_LIBRARY_URL}. */
    file: string;
}

/** Reads the list of apps. Rejects when the library can't be reached. */
export async function loadLibraryApps(): Promise<LibraryApp[]> {
    const response = await request("index.json");
    return parseLibraryIndex(await response.json());
}

/** Downloads the zip of an app, named after the app. */
export async function downloadLibraryApp(app: LibraryApp): Promise<File> {
    const response = await request(app.file);
    return new File([ await response.blob() ], `${app.id}.zip`, { type: "application/zip" });
}

/** Keeps the apps of an `index.json` that have all the fields this version reads. */
export function parseLibraryIndex(index: unknown): LibraryApp[] {
    if (!isRecord(index) || !Array.isArray(index.apps)) {
        throw new Error("The app library has an unknown format.");
    }

    const apps: LibraryApp[] = [];
    for (const app of index.apps) {
        if (!isRecord(app) || typeof app.id !== "string" || !/^[a-z0-9-]+$/.test(app.id)
            || typeof app.name !== "string" || typeof app.description !== "string"
            || typeof app.author !== "string") {
            continue;
        }
        apps.push({
            id: app.id,
            name: app.name,
            description: app.description,
            category: APP_CATEGORIES.find((category) => category === app.category) ?? "misc",
            author: app.author,
            contact: typeof app.contact === "string" ? app.contact : null,
            // An unknown value gets the strongest warning.
            scripts: app.scripts === "none" || app.scripts === "frontend" ? app.scripts : "backend",
            reviewed: app.reviewed === true,
            icon: typeof app.icon === "string" && /^bx bx[a-z0-9-]+$/.test(app.icon) ? app.icon : null,
            file: `apps/${app.id}/app.zip`
        });
    }
    return apps;
}

/** Asks the website each time, so an app that was just updated is not read from a cache. */
async function request(path: string) {
    const response = await fetch(new URL(path, APP_LIBRARY_URL), {
        credentials: "omit",
        cache: "no-cache"
    });
    if (!response.ok) {
        throw new Error(`The app library answered ${response.status}.`);
    }
    return response;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}
