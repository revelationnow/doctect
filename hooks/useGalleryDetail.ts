import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { cloudApi, GalleryDetail, ApiError, MergeRequestDto, ReviewDto } from '../services/cloudApi';
import { IMPORT_STAGE_ERROR_MESSAGE, stageImport } from '../services/importProject';
import { stageForkImport } from '../services/forkProject';
import { openGalleryProjectInEditor } from '../services/galleryOpen';
import { downloadVariantsZip } from '../services/pdfService';
import { migrateState } from '../services/migration';
import type { AppState } from '../types';
import { useSession } from '../lib/auth-client';

export interface UseGalleryDetailResult {
    project: GalleryDetail | null;
    error: string | null;
    importError: string | null;
    busy: string | null;
    mrs: MergeRequestDto[];
    isOwner: boolean;
    showHistory: boolean;
    setShowHistory: (v: boolean) => void;
    fromPath: string;
    session: ReturnType<typeof useSession>['data'];
    openInEditor: () => Promise<void>;
    fork: () => Promise<void>;
    forkVersion: (commitId: string) => Promise<void>;
    downloadAllVariants: () => Promise<void>;
    /** The published project behind an open "Download as template" dialog; null while it is closed. */
    templateExport: { state: AppState; name: string } | null;
    templateError: string | null;
    downloadAsTemplate: () => Promise<void>;
    closeTemplateExport: () => void;
    report: () => Promise<void>;
    onCloneHistoryVersion: (args: { state: unknown; commitId: string }) => Promise<void>;
    reviews: ReviewDto[];
    myReview: ReviewDto | null;
    saveReview: (args: { rating: number; body: string }) => Promise<void>;
    deleteMyReview: () => Promise<void>;
    reportReview: (reviewId: string) => Promise<void>;
}

export function useGalleryDetail(id: string | undefined): UseGalleryDetailResult {
    const navigate = useNavigate();
    const location = useLocation();
    const { data: session } = useSession();
    const [project, setProject] = useState<GalleryDetail | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [importError, setImportError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [mrs, setMrs] = useState<MergeRequestDto[]>([]);
    const [showHistory, setShowHistory] = useState(false);
    const [templateExport, setTemplateExport] = useState<{ state: AppState; name: string } | null>(null);
    const [templateError, setTemplateError] = useState<string | null>(null);
    const isOwner = !!(session?.user && project && (session.user as any).id === project.ownerId);

    useEffect(() => {
        if (!id) return;
        cloudApi.galleryDetail(id).then(setProject).catch(e => setError(e instanceof ApiError ? e.message : 'Not found'));
    }, [id]);

    useEffect(() => {
        if (isOwner && id) cloudApi.listIncomingMrs(id).then(setMrs).catch(() => {});
    }, [isOwner, id]);

    // One open per mount: a second activation before the route change commits would push a second /app entry
    // with its own target id. Navigating away unmounts the page, so the flag never needs resetting.
    const opening = useRef(false);
    const openInEditor = async () => {
        if (!id || opening.current) return;
        opening.current = true;
        openGalleryProjectInEditor(navigate, { id, name: project?.name ?? '' });
    };

    const fork = async () => {
        if (!id) return;
        setBusy('fork');
        setImportError(null);
        try {
            await stageForkImport(id);
            navigate('/app');
        } catch (e) {
            if (e instanceof ApiError && e.code === 'USERNAME_REQUIRED') {
                navigate('/welcome', { state: { from: location.pathname } });
                return;
            }
            console.error('Could not stage the fork for the editor:', e);
            setImportError(IMPORT_STAGE_ERROR_MESSAGE);
            setBusy(null);
        }
    };

    // Forks a specific historical version (vs. `fork`, which takes the source's default). Throws
    // on failure so the HistoryModal that invokes it can surface an inline error; navigates away
    // on success like the primary fork.
    const forkVersion = async (commitId: string) => {
        if (!id) return;
        setBusy('fork');
        setImportError(null);
        try {
            await stageForkImport(id, commitId);
            navigate('/app');
        } catch (e) {
            setBusy(null);
            if (e instanceof ApiError && e.code === 'USERNAME_REQUIRED') {
                navigate('/welcome', { state: { from: location.pathname } });
                return;
            }
            throw e;
        }
    };

    const downloadAllVariants = async () => {
        if (!id || !project) return;
        setBusy('download');
        try {
            const res = await cloudApi.galleryState(id);
            await downloadVariantsZip(res.state, res.name);
        } catch {
            setError('Could not generate the PDF download');
        } finally {
            setBusy(null);
        }
    };

    // Fetching the state counts as a download, as it does for the PDF zip.
    const downloadAsTemplate = async () => {
        if (!id || !project) return;
        setBusy('template');
        setTemplateError(null);
        try {
            const res = await cloudApi.galleryState(id);
            setTemplateExport({ state: migrateState(res.state), name: res.name });
        } catch {
            setTemplateError('Could not load the template for download');
        } finally {
            setBusy(null);
        }
    };
    const closeTemplateExport = () => setTemplateExport(null);

    const report = async () => {
        const reason = window.prompt('Why are you reporting this project?');
        if (!reason || !id) return;
        try { await cloudApi.report(id, reason); window.alert('Thanks — the report was sent.'); }
        catch { window.alert('Could not send report.'); }
    };

    const onCloneHistoryVersion = async ({
        state,
        commitId,
    }: { state: unknown; commitId: string }): Promise<void> => {
        if (!project) return;
        setBusy('history');
        try {
            await stageImport(
                { name: project.name, state },
                { sourceKey: `gallery-history:${project.id}:${commitId}` },
            );
            navigate('/app', { state: { viewFirst: true } });
        } catch (error) {
            console.error('Could not stage the gallery version for the editor:', error);
            throw new Error(IMPORT_STAGE_ERROR_MESSAGE);
        } finally {
            setBusy(null);
        }
    };

    const [reviews, setReviews] = useState<ReviewDto[]>([]);
    const [myReview, setMyReview] = useState<ReviewDto | null>(null);

    const loadReviews = () => {
        if (!id) return;
        cloudApi.listReviews(id)
            .then(r => { setReviews(r.reviews); setMyReview(r.myReview); })
            .catch(() => {});
    };
    // session in deps: myReview is caller-specific, so a sign-in/out must refetch.
    useEffect(loadReviews, [id, session?.user?.id]);

    const refreshAfterReviewChange = () => {
        loadReviews();
        if (id) cloudApi.galleryDetail(id).then(setProject).catch(() => {});
    };

    const saveReview = async ({ rating, body }: { rating: number; body: string }) => {
        if (!id) return;
        await cloudApi.putReview(id, { rating, body }); // ApiError propagates to the form
        refreshAfterReviewChange();
    };

    const deleteMyReview = async () => {
        if (!id) return;
        await cloudApi.deleteReview(id);
        refreshAfterReviewChange();
    };

    const reportReview = async (reviewId: string) => {
        const reason = window.prompt('Why are you reporting this review?');
        if (!reason || !id) return;
        try { await cloudApi.reportReview(id, reviewId, reason); window.alert('Thanks — the report was sent.'); }
        catch { window.alert('Could not send report.'); }
    };

    return {
        project, error, importError, busy, mrs, isOwner, showHistory, setShowHistory,
        fromPath: location.pathname, session,
        openInEditor, fork, forkVersion, downloadAllVariants, report, onCloneHistoryVersion,
        templateExport, templateError, downloadAsTemplate, closeTemplateExport,
        reviews, myReview, saveReview, deleteMyReview, reportReview,
    };
}
