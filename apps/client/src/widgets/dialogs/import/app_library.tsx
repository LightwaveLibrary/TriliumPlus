import "./app_library.css";

import { useCallback, useEffect, useRef, useState } from "preact/hooks";

import {
    APP_CATEGORIES, APP_LIBRARY_URL, type AppCategory, type AppScripts, downloadLibraryApp, type LibraryApp, loadLibraryApps
} from "../../../services/app_library.js";
import dialog from "../../../services/dialog.js";
import { t } from "../../../services/i18n.js";
import importService from "../../../services/import.js";
import options from "../../../services/options.js";
import toast from "../../../services/toast.js";
import Admonition from "../../react/Admonition.js";
import Button from "../../react/Button.js";
import { Card, CardSection } from "../../react/Card.js";
import FormTextBox from "../../react/FormTextBox.js";
import NoItems from "../../react/NoItems.js";
import SegmentedChoice from "../../react/SegmentedChoice.js";
import SelectableCard from "../../react/SelectableCard.js";
import type { ImportProvider, ImportProviderPanelProps } from "./types.js";

function AppLibraryPanel({ parentNoteId, closeDialog, setFooter }: ImportProviderPanelProps) {
    const [apps, setApps] = useState<LibraryApp[]>();
    const [failed, setFailed] = useState(false);
    const [query, setQuery] = useState("");
    const [category, setCategory] = useState<AppCategory | "all">("all");
    const [selectedId, setSelectedId] = useState<string>();

    const load = useCallback(() => {
        setFailed(false);
        loadLibraryApps().then(setApps, () => setFailed(true));
    }, []);
    useEffect(load, [load]);

    const matching = filterApps(apps ?? [], query);
    const inCategory = (id: AppCategory) => matching.filter((app) => app.category === id);
    const groups = APP_CATEGORIES
        .filter((id) => category === "all" || category === id)
        .map((id) => ({ id, apps: inCategory(id) }))
        .filter((group) => group.apps.length > 0);
    const found = groups.flatMap((group) => group.apps);
    const selected = found.find((app) => app.id === selectedId);

    const doImport = useCallback(async () => {
        if (!selected || !await dialog.confirm(<RiskWarning app={selected} />)) {
            return;
        }
        closeDialog();
        await importApp(selected, parentNoteId);
    }, [selected, parentNoteId, closeDialog]);

    // The footer depends only on whether an app is selected, as in the other panels.
    const doImportRef = useRef(doImport);
    doImportRef.current = doImport;
    const hasSelection = !!selected;
    useEffect(() => {
        setFooter(
            <Button text={t("app_library.import")} kind="primary" disabled={!hasSelection} onClick={() => void doImportRef.current()} />
        );
    }, [hasSelection, setFooter]);

    return (
        <Card heading={t("app_library.choose_app")}>
            <CardSection>
                <p className="import-files-description">
                    {t("app_library.description_long")}{" "}
                    <a href={APP_LIBRARY_URL} target="_blank" rel="noopener noreferrer">{t("app_library.open_website")}</a>
                </p>
                {apps && apps.length > 0 && <>
                    <FormTextBox
                        type="search" currentValue={query} onChange={setQuery}
                        placeholder={t("app_library.search")} aria-label={t("app_library.search")}
                    />
                    <SegmentedChoice
                        className="app-library-categories" currentValue={category} onChange={setCategory}
                        options={[
                            { value: "all", label: t("app_library.category_all"), count: matching.length },
                            ...APP_CATEGORIES.map((id) => ({ value: id, label: CATEGORIES[id](), count: inCategory(id).length }))
                        ]}
                    />
                </>}
                {groups.map((group) => (
                    <section key={group.id} className="app-library-list">
                        <h5>{CATEGORIES[group.id]()}</h5>
                        {group.apps.map((app) => (
                            <SelectableCard
                                key={app.id} icon={app.icon ?? "bx bx-extension"} title={app.name}
                                selected={app === selected} onSelect={() => setSelectedId(app.id)}
                                description={<>
                                    <span className="app-library-summary">{app.description}</span>
                                    <span>{describeApp(app)}</span>
                                </>}
                            />
                        ))}
                    </section>
                ))}
                {failed && (
                    <NoItems size="small" icon="bx bx-error-circle" text={t("app_library.load_failed")}>
                        <Button text={t("app_library.retry")} onClick={load} />
                    </NoItems>
                )}
                {!failed && !apps && <NoItems size="small" icon="bx bx-loader-circle bx-spin" text={t("app_library.loading")} />}
                {apps && found.length === 0 && <NoItems size="small" icon="bx bx-search" text={t("app_library.no_apps")} />}
            </CardSection>
        </Card>
    );
}

function RiskWarning({ app }: { app: LibraryApp }) {
    return (
        <>
            <p><strong>{t("app_library.risk_title", { name: app.name })}</strong></p>
            <p>{RISKS[app.scripts]()}</p>
            {!app.reviewed && <p>{t("app_library.risk_not_reviewed")}</p>}
            {app.scripts === "backend" && !options.is("backendScriptingEnabled") && (
                <Admonition type="note">{t("app_library.backend_scripts_off")}</Admonition>
            )}
            <p>{t("app_library.risk_question")}</p>
        </>
    );
}

async function importApp(app: LibraryApp, parentNoteId: string) {
    let file: File;
    try {
        file = await downloadLibraryApp(app);
    } catch {
        toast.showError(t("app_library.download_failed", { name: app.name }));
        return;
    }
    // Safe import stays on for an app listed without scripts, so a script the library missed is disabled.
    await importService.uploadFiles("notes", parentNoteId, [file], {
        safeImport: app.scripts === "none" ? "true" : "false",
        shrinkImages: "false"
    }).catch(() => {});
}

function filterApps(apps: LibraryApp[], query: string) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return apps.filter((app) => {
        const text = `${app.name} ${app.description} ${app.author}`.toLowerCase();
        return words.every((word) => text.includes(word));
    });
}

function describeApp(app: LibraryApp) {
    const parts = [t("app_library.by_author", { author: app.author }), SCRIPTS[app.scripts]()];
    if (!app.reviewed) {
        parts.push(t("app_library.not_reviewed"));
    }
    return parts.join(" · ");
}

const CATEGORIES: Record<AppCategory, () => string> = {
    themes: () => t("app_library.category_themes"),
    utilities: () => t("app_library.category_utilities"),
    misc: () => t("app_library.category_misc")
};

const SCRIPTS: Record<AppScripts, () => string> = {
    none: () => t("app_library.scripts_none"),
    frontend: () => t("app_library.scripts_frontend"),
    backend: () => t("app_library.scripts_backend")
};

const RISKS: Record<AppScripts, () => string> = {
    none: () => t("app_library.risk_none"),
    frontend: () => t("app_library.risk_frontend"),
    backend: () => t("app_library.risk_backend")
};

const provider: ImportProvider = {
    id: "app-library",
    helpPage: "YuvhsGAqFTkp",
    name: t("app_library.name"),
    icon: "bx bx-store",
    description: t("app_library.description"),
    Panel: AppLibraryPanel
};

export default provider;
