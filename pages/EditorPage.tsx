import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useBlocker } from 'react-router-dom';
import type { BlockerFunction } from 'react-router-dom';
import { AlertTriangle, Coffee, Eye, Github, Square, X } from 'lucide-react';
import clsx from 'clsx';
import { ProjectEditor } from '../components/ProjectEditor';
import { TabBar } from '../components/TabBar';
import { NewProjectModal } from '../components/NewProjectModal';
import { CloseProjectConfirmModal } from '../components/CloseProjectConfirmModal';
import { AccountMenu } from '../components/AccountMenu';
import { CloudMenu } from '../components/cloud/CloudMenu';
import { LocalSaveStatus } from '../components/workspace/LocalSaveStatus';
import { UnsavedNavigationDialog } from '../components/workspace/UnsavedNavigationDialog';
import { KOFI_URL } from '../constants/editor';
import {
  useWorkspaceProjectWrites,
  type StructuralWorkspaceCommand,
  type WorkspaceProjectWrites,
} from '../hooks/useWorkspaceProjectWrites';
import { useIncrementalProjectWrites } from '../hooks/useIncrementalProjectWrites';
import { useEditorFormFactor } from '../hooks/useEditorFormFactor';
import { FormFactorProvider } from '../components/editor-layout/FormFactorContext';
import { BackDismissProvider, isSameRouteNavigation, useBackDismiss } from '../components/editor-layout/useBackDismiss';
import { EditorChromeContext, type EditorChrome } from '../components/editor-layout/EditorChromeContext';
import { getNormalizedWorkspaceSession, isNormalizedWorkspaceStore } from '../services/localWorkspace/NormalizedWorkspaceStore';
import type { WorkspaceEditingSession } from '../services/localWorkspace/workspaceEditingSession';
import { downloadJson } from '../services/browserDownload';
import { createGeneratedAppState } from '../services/generatedProjectState';
import { trackEvent } from '../services/analytics';
import {
  createBlankProject,
  createNotebookProject,
  createPlannerProject,
  type ProjectPreset,
} from '../services/presets';
import type { GeneratorSourceDraft } from '../services/generatorVisualPreview';
import type {
  LocalWorkspaceStore,
  WorkspaceProject,
  WorkspaceSnapshot,
} from '../services/localWorkspace/index';
import type { GeneratedProject } from '../services/validateGeneratedProject';
import type { CloudProject } from '../services/cloudApi';
import type { EditorOpenAt } from '../services/galleryOpen';
import { computePageOrder } from '../services/pageLinks';
import { ProjectViewer, ProjectViewerBoundary, type ProjectView } from '../components/workspace/ProjectViewer';
import type { AppState } from '../types';
import { TouchColorPickerHost } from '../components/color/TouchColorPickerHost';

export type Project = WorkspaceProject;

export interface EditorPageProps {
  store: LocalWorkspaceStore;
  initialWorkspace: WorkspaceSnapshot;
  initialWarnings: string[];
  onWorkspaceChange?: (snapshot: WorkspaceSnapshot) => void;
  /** Gallery Direct Open: called once after the editor's first drawn frame, so the gate can lift its loading screen. */
  onReady?: () => void;
  openAt?: EditorOpenAt;
  /** Begin in the viewer, on the active project. */
  startInViewer?: boolean;
}

interface ClosingProjectIntent {
  projectId: string;
  authorityEpoch: number;
}

/** What the viewer is showing of an open project: its content when View was chosen, unsaved edits included. */
interface Viewing { projectId: string; name: string; state: AppState }

/** The page on screen: in template view, the selected page if it uses that template, otherwise the first that does. */
const pageShown = (state: AppState): string => {
  if (state.viewMode !== 'templates' || state.nodes[state.selectedNodeId]?.type === state.selectedTemplateId) return state.selectedNodeId;
  return computePageOrder(state).find(id => state.nodes[id].type === state.selectedTemplateId) ?? state.selectedNodeId;
};

function EditorViewer({ viewing, onViewChange, onEdit, onFailed }: {
  viewing: Viewing; onViewChange(view: ProjectView): void; onEdit(): void; onFailed(): void;
}) {
  useBackDismiss(true, onEdit);
  return <ProjectViewerBoundary onFailed={onFailed}>
    <ProjectViewer projectId={viewing.projectId} name={viewing.name} project={viewing.state} onViewChange={onViewChange} onEdit={onEdit} />
  </ProjectViewerBoundary>;
}

const newProjectId = (): string => `proj_${crypto.randomUUID()}`;
const newCustomPresetId = (): string => `custom_${crypto.randomUUID()}`;

const projectJsonFilename = (project: WorkspaceProject): string => {
  const safeName = project.name.trim().replace(/\s+/g, '_') || 'Project';
  return `${safeName}_${new Date().toISOString().split('T')[0]}.json`;
};

const commandErrorMessage = (error: unknown): string => (
  error instanceof Error ? error.message : 'Local workspace command failed.'
);

/** The save status shown while a project has no recorded save state yet. */
const SAVED_LOCALLY: React.ComponentProps<typeof LocalSaveStatus>['state'] = { status: 'saved' };
/** The header's page links (Home, Gallery, Docs), for the phone overflow's Navigate group. */
const PAGE_NAVIGATION: NonNullable<EditorChrome['navigation']> = [
  { label: 'Home', to: '/' }, { label: 'Gallery', to: '/gallery' }, { label: 'Docs', to: '/docs' },
];

type PageWrites = Omit<WorkspaceProjectWrites, 'commitStructural'> & {
  commitStructural(command: StructuralWorkspaceCommand, expectedAuthorityEpoch?: number): Promise<unknown>;
};
function LegacyEditorPage(props: EditorPageProps) {
  const writes = useWorkspaceProjectWrites(props.store, props.initialWorkspace, props.onWorkspaceChange);
  return <EditorPageShell {...props} writes={writes} />;
}
function NormalizedEditorPage(props: EditorPageProps) {
  const editing = getNormalizedWorkspaceSession(props.store);
  if (!editing) throw Error('Normalized editor was mounted without editing admission.');
  const view = useSyncExternalStore(editing.subscribe, editing.getSnapshot, editing.getSnapshot);
  useEffect(() => {
    const flush = () => { if (document.visibilityState === 'hidden') void editing.flush().catch(() => {}); };
    document.addEventListener('visibilitychange', flush); return () => document.removeEventListener('visibilitychange', flush);
  }, [editing]);
  const writes: PageWrites = { ...view, updateProject: editing.updateProject, commitStructural: editing.commitStructural, retryProject: editing.retryProject };
  return <EditorPageShell {...props} writes={writes} editing={editing} />;
}
export function EditorPage(props: EditorPageProps): React.ReactElement {
  // Constructor identity is fixed. Failure never switches a normalized store to a historical writer.
  return isNormalizedWorkspaceStore(props.store) ? <NormalizedEditorPage {...props} /> : <LegacyEditorPage {...props} />;
}
function NormalizedProjectPane({ editing, store, project, active, openAt, onCreateGeneratedProject, onSaveCustomPreset }: {
  editing: WorkspaceEditingSession; store: LocalWorkspaceStore; project: WorkspaceProject; active: boolean; openAt?: EditorOpenAt;
  onCreateGeneratedProject: React.ComponentProps<typeof ProjectEditor>['onCreateGeneratedProject'];
  onSaveCustomPreset: React.ComponentProps<typeof ProjectEditor>['onSaveCustomPreset'];
}) {
  const binding = editing.bindingFor(project.id), epoch = editing.getSnapshot().authorityEpochs.get(project.id)!;
  const writer = useIncrementalProjectWrites({ projectId: project.id, authorityEpoch: epoch, binding, store,
    resolveAuthority: () => editing.project(project.id), flushPending: () => editing.flush(project.id) });
  useLayoutEffect(() => editing.registerWriter(project.id, writer), [editing, project.id, writer.writeOwner]);
  useLayoutEffect(() => { editing.noteWriter(project.id, writer); }, [editing, project.id, writer.documentState, writer.preferenceState]);
  return <ProjectEditor projectId={project.id} projectName={project.name} initialState={project.initialState} isActive={active} openAt={openAt}
    incremental={binding}
    onDocumentEdit={event => { void editing.persistEditor(project.id, event.editorGeneration, () => writer.updateDocument(project.id, event, epoch)); }}
    onPreferencesChange={(patch, metadata) => { void editing.persistEditor(project.id, metadata.editorGeneration,
      () => writer.updatePreferences(project.id, patch, metadata, epoch)); }}
    onStateChange={() => { throw Error('Full-state autosave reached the incremental editor.'); }}
    onNameChange={() => { throw Error('Legacy name callback reached the incremental editor.'); }}
    onCreateGeneratedProject={onCreateGeneratedProject} onSaveCustomPreset={onSaveCustomPreset} />;
}

function EditorPageShell({
  store,
  initialWorkspace,
  initialWarnings,
  onWorkspaceChange,
  onReady,
  openAt: openedAt,
  startInViewer,
  writes,
  editing,
}: EditorPageProps & { writes: PageWrites; editing?: WorkspaceEditingSession }): React.ReactElement {
  // Gallery Direct Open: tell the bootstrap gate the editor has drawn its first frame, so it can lift the loading screen.
  const onReadyRef = useRef(onReady);
  useLayoutEffect(() => { onReadyRef.current = onReady; });
  useEffect(() => { const frame = requestAnimationFrame(() => onReadyRef.current?.()); return () => cancelAnimationFrame(frame); }, []);
  const {
    workspace,
    authorityEpochs,
    saveStates,
    hasUnsavedWork,
    updateProject,
    commitStructural,
    retryProject,
  } = writes;
  const [loadWarnings, setLoadWarnings] = useState(initialWarnings);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [showNewProjectModal, setShowNewProjectModal] = useState(false);
  const [presetCommandBusy, setPresetCommandBusy] = useState(false);
  const [closingProjectIntent, setClosingProjectIntent] = useState<ClosingProjectIntent | null>(
    null,
  );
  const editorShellRef = useRef<HTMLDivElement>(null);
  const presetCommandBusyRef = useRef(false);
  // Touch overlay entries are navigations between two /app locations: never a reason to prompt.
  const blocker = useBlocker(useCallback<BlockerFunction>(({ currentLocation, nextLocation }) => (
    hasUnsavedWork && !isSameRouteNavigation(currentLocation, nextLocation)
  ), [hasUnsavedWork]));
  const navigationBlocked = blocker.state === 'blocked';
  const editorMode = useEditorFormFactor();
  const formFactor = editorMode.layout;

  const { projects, activeProjectId } = workspace;
  const activeProject = projects.find(project => project.id === activeProjectId);
  const closingProject = closingProjectIntent
    ? projects.find(project => project.id === closingProjectIntent.projectId)
    : undefined;

  const readForViewer = (project: WorkspaceProject): Viewing => {
    const { name, initialState } = editing ? editing.readProject(project.id, authorityEpochs.get(project.id)) : project;
    return { projectId: project.id, name, state: { ...initialState, selectedNodeId: pageShown(initialState) } };
  };
  const [viewing, setViewing] = useState<Viewing | undefined>(() => (startInViewer && activeProject ? readForViewer(activeProject) : undefined));
  const viewed = useRef<ProjectView | undefined>(undefined), viewButton = useRef<HTMLButtonElement>(null);
  // The latest request wins: the one from the gate, then the page a viewer opened here was left on.
  const [leftAt, setLeftAt] = useState<EditorOpenAt>();
  const openAt = leftAt ?? openedAt;
  const openViewer = () => {
    if (!activeProject) return;
    viewed.current = undefined;
    try { setViewing(readForViewer(activeProject)); } catch (error) { setCommandError(commandErrorMessage(error)); }
  };
  const leaveViewer = () => {
    if (viewing && viewed.current) setLeftAt({ projectId: viewing.projectId, ...viewed.current });
    setViewing(undefined);
  };
  const isViewing = viewing !== undefined, wasViewing = useRef(isViewing);
  useEffect(() => {
    if (wasViewing.current && !isViewing) viewButton.current?.focus({ preventScroll: true });
    wasViewing.current = isViewing;
  }, [isViewing]);

  useEffect(() => {
    if (!hasUnsavedWork) return undefined;
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', preventUnload);
    return () => window.removeEventListener('beforeunload', preventUnload);
  }, [hasUnsavedWork]);

  const commitAndApply = async (
    command: StructuralWorkspaceCommand,
    expectedAuthorityEpoch?: number,
  ): Promise<boolean | null> => {
    setCommandError(null);
    try {
      await commitStructural(command, expectedAuthorityEpoch);
      setCommandError(null);
      return true;
    } catch (error) {
      setCommandError(commandErrorMessage(error));
      return null;
    }
  };

  const handleCreateProject = async (preset: ProjectPreset): Promise<void> => {
    if (presetCommandBusyRef.current) return;
    let initialState: AppState;
    let name: string;

    if (preset === 'planner_2026') {
      initialState = createPlannerProject();
      name = 'Planner 2026';
    } else if (preset === 'notebook') {
      initialState = createNotebookProject();
      name = 'My Notebook';
    } else if (preset === 'blank') {
      initialState = createBlankProject();
      name = 'Blank Project';
    } else {
      const customPreset = workspace.customPresets.find(candidate => candidate.id === preset);
      if (!customPreset) {
        setCommandError('This preset is no longer available. Nothing was created.');
        return;
      }
      initialState = structuredClone(customPreset.initialState);
      name = customPreset.title;
    }

    presetCommandBusyRef.current = true;
    setPresetCommandBusy(true);
    try {
      const created = await commitAndApply({
        type: 'create-and-activate-project',
        project: { id: newProjectId(), name, initialState },
      });
      if (!created) return;
      setShowNewProjectModal(false);
      trackEvent('project_created', { preset, baseName: name });
    } finally {
      presetCommandBusyRef.current = false;
      setPresetCommandBusy(false);
    }
  };

  const handleSaveCustomPreset = async (
    title: string,
    desc: string,
    initialState: AppState,
  ): Promise<boolean> => {
    try {
      await commitStructural({
        type: 'save-custom-preset',
        preset: {
          id: newCustomPresetId(),
          title,
          desc,
          isCustom: true,
          initialState: structuredClone(initialState),
        },
      });
      return true;
    } catch {
      return false;
    }
  };

  const handleDeleteCustomPreset = async (presetId: string): Promise<void> => {
    if (presetCommandBusyRef.current) return;
    presetCommandBusyRef.current = true;
    setPresetCommandBusy(true);
    setCommandError(null);
    try {
      await commitStructural({ type: 'delete-custom-preset', presetId });
    } catch {
      setCommandError('Preset was not deleted. Nothing was changed.');
    } finally {
      presetCommandBusyRef.current = false;
      setPresetCommandBusy(false);
    }
  };

  const handleActivateProject = async (projectId: string): Promise<void> => {
    if (projectId === activeProjectId) return;
    await commitAndApply({ type: 'activate-project', projectId });
  };

  const executeCloseProject = async (): Promise<void> => {
    if (!closingProjectIntent) return;
    const successor = projects.length === 1
      ? {
          id: newProjectId(),
          name: 'Blank Project',
          initialState: createBlankProject(),
        }
      : undefined;
    const closed = await commitAndApply({
      type: 'close-project',
      projectId: closingProjectIntent.projectId,
      ...(successor ? { successor } : {}),
    }, closingProjectIntent.authorityEpoch);
    if (!closed) return;
    setClosingProjectIntent(null);
  };

  const downloadProjectJson = (project: WorkspaceProject): boolean => {
    try {
      const current = editing ? editing.readProject(project.id, authorityEpochs.get(project.id)) : project;
      downloadJson(current.initialState, projectJsonFilename(current)); return true;
    } catch (error) { setCommandError(commandErrorMessage(error)); return false; }
  };

  const handleSaveAndClose = async (): Promise<void> => {
    if (!closingProject) return;
    if (!downloadProjectJson(closingProject)) return;
    await executeCloseProject();
  };

  const handleUpdateProjectName = (
    projectId: string,
    authorityEpoch: number,
    name: string,
  ): void => {
    void updateProject(projectId, project => ({ ...project, name }), authorityEpoch);
  };

  const handleUpdateProjectState = (
    projectId: string,
    authorityEpoch: number,
    initialState: AppState,
  ): void => {
    void updateProject(
      projectId,
      project => ({ ...project, initialState }),
      authorityEpoch,
    );
  };

  const handleCreateGeneratedProject = async (
    sourceProjectId: string,
    name: string,
    generated: GeneratedProject,
    source: GeneratorSourceDraft,
  ): Promise<boolean> => {
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 100) return false;
    const project: WorkspaceProject = {
      id: newProjectId(),
      name: trimmedName,
      initialState: createGeneratedAppState(
        createBlankProject(),
        generated,
        source,
        new Date().toISOString(),
      ),
      revision: 0,
    };
    const created = await commitAndApply({ type: 'create-and-activate-project', project });
    if (!created) return false;
    trackEvent('project_created_from_generator', {
      sourceProjectId,
      nodeCount: Object.keys(generated.nodes).length,
    });
    return true;
  };

  const handleLinkCloud = async (
    projectId: string,
    authorityEpoch: number,
    cloud: { projectId: string; lastSyncedCommitId: string },
  ): Promise<boolean> => {
    return updateProject(projectId, project => ({ ...project, cloud }), authorityEpoch);
  };

  const handleRestoreState = async (
    projectId: string,
    authorityEpoch: number,
    initialState: AppState,
    cloud?: { projectId: string; lastSyncedCommitId: string },
  ): Promise<boolean> => {
    return updateProject(projectId, project => ({
      ...project,
      initialState,
      ...(!editing ? { revision: (project.revision ?? 0) + 1 } : {}),
      ...(cloud ? { cloud } : {}),
    }), authorityEpoch);
  };

  // The phone top bar replaces this header; it gets the same tab, save, cloud and account pieces.
  // Memoised on the data it shows, so the touch chrome does not re-render with every page render:
  // the handlers above are plain closures rebuilt each render, so the chrome's callbacks reach
  // them through `latest` at call time (what a freshly rendered header would call) instead of
  // pinning one render's copies.
  const latest = useRef({ openViewer, handleActivateProject, downloadProjectJson, handleLinkCloud, handleRestoreState, retryProject });
  useLayoutEffect(() => {
    latest.current = { openViewer, handleActivateProject, downloadProjectJson, handleLinkCloud, handleRestoreState, retryProject };
  });
  const activeSaveState = activeProject ? saveStates.get(activeProject.id) ?? SAVED_LOCALLY : null;
  // The sheet mounts the chrome's CloudMenu afresh on every ⋯ open; this keeps its fetched cloud
  // project for the page's lifetime, as the header popover keeps its own by staying mounted.
  const cloudProjectCache = useRef(new Map<string, CloudProject>()).current;
  const chrome = useMemo<EditorChrome>(() => ({
    projects,
    activeProjectId,
    onSelectProject: projectId => { void latest.current.handleActivateProject(projectId); },
    onCloseProject: projectId => {
      const authorityEpoch = authorityEpochs.get(projectId);
      if (authorityEpoch === undefined) return;
      setClosingProjectIntent({ projectId, authorityEpoch });
    },
    onNewProject: () => {
      setCommandError(null);
      setShowNewProjectModal(true);
    },
    onView: activeProject ? () => latest.current.openViewer() : undefined,
    saveStatus: activeProject && activeSaveState ? (
      <LocalSaveStatus
        state={activeSaveState}
        onRetry={() => latest.current.retryProject(activeProject.id)}
        onDownload={() => latest.current.downloadProjectJson(activeProject)}
      />
    ) : null,
    cloudMenu: activeProject ? (
      <CloudMenu
        project={activeProject}
        cloudProjectCache={cloudProjectCache}
        getWorkingProject={editing ? () => editing.readProject(activeProject.id, authorityEpochs.get(activeProject.id)) : undefined}
        onLinkCloud={cloud => latest.current.handleLinkCloud(
          activeProject.id,
          authorityEpochs.get(activeProject.id) ?? 0,
          cloud,
        )}
        onRestoreState={(state, cloud) => latest.current.handleRestoreState(
          activeProject.id,
          authorityEpochs.get(activeProject.id) ?? 0,
          state,
          cloud,
        )}
      />
    ) : null,
    accountMenu: <AccountMenu />,
    navigation: PAGE_NAVIGATION,
  }), [projects, activeProjectId, activeProject, authorityEpochs, activeSaveState, editing, cloudProjectCache]);

  return (
    <FormFactorProvider value={formFactor} input={editorMode.input}>
    <BackDismissProvider hold={navigationBlocked}>
    <TouchColorPickerHost />
    <EditorChromeContext.Provider value={chrome}>
    <div
      ref={editorShellRef}
      data-editor-shell=""
      className="flex h-screen w-screen flex-col overflow-hidden bg-slate-200"
      inert={isViewing || undefined}
      aria-hidden={isViewing || undefined}
    >
      {formFactor !== 'phone' && (
      <header className="z-20 flex h-12 shrink-0 items-center gap-3 border-b bg-white px-3 sm:gap-4 sm:px-4">
        <Link
          to="/"
          className="mr-1 flex items-center gap-2 text-lg font-bold text-slate-800 transition-opacity hover:opacity-80 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 sm:mr-4"
          title="Back to Home"
        >
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-600 text-white">
            <Square size={16} fill="currentColor" className="text-white" />
          </div>
          <span className="hidden md:inline">PDF Architect</span>
        </Link>

        <div className="h-full min-w-0 flex-1 overflow-hidden">
          <TabBar
            projects={projects}
            activeProjectId={activeProjectId}
            onSelect={projectId => { void handleActivateProject(projectId); }}
            onClose={projectId => {
              const authorityEpoch = authorityEpochs.get(projectId);
              if (authorityEpoch === undefined) return;
              setClosingProjectIntent({ projectId, authorityEpoch });
            }}
            onNew={() => {
              setCommandError(null);
              setShowNewProjectModal(true);
            }}
          />
        </div>

        {activeProject && (
          <button ref={viewButton} type="button" onClick={openViewer} title="View the pages without editing"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-slate-300 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500">
            <Eye size={14} aria-hidden="true" /> View
          </button>
        )}

        {activeProject && (
          <LocalSaveStatus
            state={saveStates.get(activeProject.id) ?? { status: 'saved' }}
            onRetry={() => retryProject(activeProject.id)}
            onDownload={() => downloadProjectJson(activeProject)}
          />
        )}

        <div className="hidden items-center gap-3 sm:flex">
          <AccountMenu />
          {activeProject && (
            <CloudMenu
              project={activeProject}
              getWorkingProject={editing ? () => editing.readProject(activeProject.id, authorityEpochs.get(activeProject.id)) : undefined}
              onLinkCloud={cloud => handleLinkCloud(
                activeProject.id,
                authorityEpochs.get(activeProject.id) ?? 0,
                cloud,
              )}
              onRestoreState={(state, cloud) => handleRestoreState(
                activeProject.id,
                authorityEpochs.get(activeProject.id) ?? 0,
                state,
                cloud,
              )}
            />
          )}
          <a
            href="https://github.com/doctect/doctect"
            target="_blank"
            rel="noopener noreferrer"
            className="text-slate-400 transition-colors hover:text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            title="View on GitHub"
          >
            <Github size={18} />
          </a>
          <a
            href={KOFI_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-slate-400 transition-colors hover:text-rose-600 focus:outline-none focus:ring-2 focus:ring-blue-500"
            title="Support the project on Ko-fi"
          >
            <Coffee size={18} />
          </a>
          <Link to="/gallery" className="text-xs font-medium text-slate-500 hover:text-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500">
            Gallery
          </Link>
          <Link to="/docs" className="text-xs font-medium text-slate-500 hover:text-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500">
            Docs
          </Link>
        </div>
      </header>
      )}

      {loadWarnings.length > 0 && (
        <div role="alert" className="flex items-start gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <div className="flex-1 space-y-1">
            {loadWarnings.map((warning, index) => (
              <div key={`${index}:${warning}`}>{warning}</div>
            ))}
          </div>
          <button
            type="button"
            aria-label="Dismiss project load warnings"
            onClick={() => setLoadWarnings([])}
            className="text-amber-700 hover:text-amber-950 focus:outline-none focus:ring-2 focus:ring-amber-700"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {commandError && !showNewProjectModal && (
        <div role="alert" className="flex items-center gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800">
          <AlertTriangle size={15} className="shrink-0" />
          <span className="min-w-0 flex-1 break-words">{commandError}</span>
          <button
            type="button"
            aria-label="Dismiss local workspace error"
            onClick={() => setCommandError(null)}
            className="shrink-0 text-red-700 hover:text-red-950 focus:outline-none focus:ring-2 focus:ring-red-700"
          >
            <X size={15} />
          </button>
        </div>
      )}

      <div className="relative flex-1 overflow-hidden bg-slate-100">
        {projects.map(project => {
          const authorityEpoch = authorityEpochs.get(project.id) ?? 0;
          return (
            <div
              key={`${project.id}:${project.revision ?? 0}:${authorityEpoch}`}
              data-testid="project-pane"
              data-active={project.id === activeProjectId ? 'true' : 'false'}
              inert={editing?.getSnapshot().blocked || undefined}
              className={clsx(
                'absolute inset-0 h-full w-full',
                project.id === activeProjectId
                  ? 'z-10 opacity-100'
                  : 'pointer-events-none z-0 opacity-0',
              )}
            >
              {editing ? <NormalizedProjectPane editing={editing} store={store} project={project}
                active={project.id === activeProjectId && !editing.getSnapshot().blocked}
                openAt={openAt?.projectId === project.id ? openAt : undefined}
                onCreateGeneratedProject={(name, generated, source) => handleCreateGeneratedProject(project.id, name, generated, source)}
                onSaveCustomPreset={handleSaveCustomPreset} /> : <ProjectEditor
                projectId={project.id}
                projectName={project.name}
                initialState={project.initialState}
                isActive={project.id === activeProjectId}
                onNameChange={name => handleUpdateProjectName(project.id, authorityEpoch, name)}
                onStateChange={state => handleUpdateProjectState(project.id, authorityEpoch, state)}
                onCreateGeneratedProject={(name, generated, source) => (
                  handleCreateGeneratedProject(project.id, name, generated, source)
                )}
                onSaveCustomPreset={handleSaveCustomPreset}
              />}
            </div>
          );
        })}
      </div>

      {editing?.getSnapshot().blocked && <div role="alert" className="border-t bg-amber-50 px-4 py-2 text-sm text-amber-900">
        Local editing is paused. Open work and Undo history are preserved.
        <button type="button" onClick={() => editing.retryProject()} className="ml-3 underline">Retry local storage</button>
      </div>}

      <NewProjectModal
        isOpen={showNewProjectModal}
        customPresets={workspace.customPresets}
        busy={presetCommandBusy}
        error={commandError}
        onClose={() => {
          if (presetCommandBusyRef.current) return;
          setShowNewProjectModal(false);
          setCommandError(null);
        }}
        onSelectPreset={handleCreateProject}
        onDeleteCustomPreset={handleDeleteCustomPreset}
      />

      <CloseProjectConfirmModal
        isOpen={Boolean(closingProjectIntent)}
        onClose={() => setClosingProjectIntent(null)}
        onConfirmClose={executeCloseProject}
        onSaveAndClose={handleSaveAndClose}
        projectName={closingProject?.name ?? 'Project'}
      />

    </div>
    {viewing && <EditorViewer viewing={viewing} onViewChange={view => { viewed.current = view; }} onEdit={leaveViewer}
      onFailed={() => { setViewing(undefined); setCommandError('These pages could not be shown in the viewer.'); }} />}
    {navigationBlocked && (
      <UnsavedNavigationDialog
        backgroundRef={editorShellRef}
        onStay={() => blocker.reset()}
        onLeave={() => blocker.proceed()}
      />
    )}
    </EditorChromeContext.Provider>
    </BackDismissProvider>
    </FormFactorProvider>
  );
}
