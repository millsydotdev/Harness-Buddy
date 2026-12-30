import { createElement as h, useEffect, useMemo, useReducer, useRef, useState, type ReactElement } from 'react';
import { Box, Text, useApp, useInput, useWindowSize } from 'ink';
import type { TuiDashboardModel } from './model.js';
import { buildTuiDashboardModel, harnessDisplayName } from './model.js';
import { tuiLayoutMode, visibleRange } from './layout.js';
import { fuzzyScore, initialTuiState, reduceTuiState, tuiRouteForQuickKey, tuiRoutes, type RankedMatch, type TuiLibrarySort, type TuiRoute } from './state.js';
import { tuiTheme as theme } from './theme.js';
import { detectTuiTerminalCapabilities } from './terminal.js';
import {
  AppHeader,
  approvedSourceItem,
  ContextualInspector,
  FileDraftDialog,
  doctorItems,
  ErrorState,
  FloatingDialog,
  goalItems,
  harnessItem,
  LoadingState,
  NavigationBar,
  Notification,
  ManagementDialog,
  LspNavigationDialog,
  ProjectSearchDialog,
  ProjectReplaceDialog,
  HomeDashboard,
  replayItems,
  resourceItem,
  packCatalogItem,
  localResourceMetadataItem,
  filterTuiLibraryItems,
  SearchInput,
  SelectableResourceList,
  ShortcutFooter,
  type TuiItem,
  WorkspaceScope
} from './components.js';
import { searchTuiDiscovery } from './discovery.js';
import { listTuiLocalResourceMetadata, searchTuiLocalResourceMetadata } from './local_resources.js';
import { resourceKindLabel } from './components.js';
import { trustSkill } from '../skills.js';
import { approveCapabilityActivation, previewCapabilityWiring, trustCapability, wireCapability, type NativeHarness, type WiringScope } from '../capabilities.js';
import { installApprovedSkill } from '../approved_sources.js';
import { installOnlinePack, previewOnlinePack } from '../packs.js';
import { dataHome } from '../store.js';
import { createProjectTask, taskDisplayText, taskEmptyMessage, taskItem, taskProjectPath, taskStatusFromKey, updateProjectTaskStatus } from './tasks.js';
import { captureProjectRootIdentity, childProjectPath, cleanProjectFileDisplay, createProjectTextFile, projectFileItems, projectFilePathLabel, readProjectTextFile, readProjectTextSnapshot, validateProjectTextFileName, type ProjectRootIdentity } from './files.js';
import { editEditorDocument, editorCloseDecision, editorDirty, editorSelection, editorTextWithinLimit, nextEditorTabIndex, initialEditorDocument, moveEditorCursor, moveEditorVertical, redoEditorDocument, replaceEditorRange, selectEditorAll, undoEditorDocument, type EditorDocument } from './editor.js';
import { diagnosticFreshnessLabel, filterAndSortProblems, projectProblemCounts, projectProblemItem, problemsMatchDocument, queryProjectProblems, type ProblemFilter, type ProblemSort, type ProjectProblemsSnapshot } from './problems.js';
import { searchProjectText, searchTextBuffer, type ProjectSearchMatch } from './search.js';
import { lspNavigationOperationLabel, queryProjectLspNavigation, readCurrentLspNavigationTarget, type LspNavigationLocation, type LspNavigationOperation, type LspNavigationResult } from './lsp_navigation.js';

export interface TuiAppProps {
  projectPath?: string;
  home?: string;
  model?: TuiDashboardModel;
  initialRoute?: TuiRoute;
}

interface TuiLspNavigationPanel { operation: LspNavigationOperation; filePath: string; line: number; character: number; loading: boolean; error?: string; result?: LspNavigationResult; locations:LspNavigationLocation[]; selected: number; textOffset:number; rootIdentity: ProjectRootIdentity }

const routes: readonly TuiRoute[] = tuiRoutes;
const actions = [
  { label: 'Open Home', route: 'home' as const },
  { label: 'Browse AI tools', route: 'harnesses' as const },
  { label: 'Browse your library', route: 'library' as const },
  { label: 'Find resources', route: 'discover' as const },
  { label: 'Project tasks', route: 'tasks' as const },
  { label: 'Project files · save new text only', route: 'files' as const },
  { label: 'Project Problems · approved LSP diagnostics', route: 'problems' as const },
  { label: 'More · Setup and health', route: 'doctor' as const },
  { label: 'More · Goals and reviews', route: 'goals' as const },
  { label: 'More · Recent activity', route: 'replay' as const },
  { label: 'Refresh local environment', route: 'refresh' as const }
];

type TuiManagementAction =
  | { kind: 'trust-skill'; id: string; sha256: string; label: string }
  | { kind: 'trust-capability'; id: string; sha256: string; label: string }
  | { kind: 'approve-activation'; id: string; sha256: string; label: string; permissions: string[] }
  | { kind: 'preview-wire'; id: string; harness: NativeHarness; scope: WiringScope; label: string }
  | { kind: 'install-approved-skill'; sourceId: string; candidateId: string; sha256: string; label: string }
  | { kind: 'preview-pack'; source: string; expectedDigest?: string; label: string }
  | { kind: 'install-pack'; source: string; expectedDigest: string; label: string };

export function managementActionsFor(item: TuiItem | undefined, model: TuiDashboardModel | undefined, contextHarness: string): TuiManagementAction[] {
  if (!item) return [];
  if (item.discoveryType === 'approved-skill' && item.sourceId && item.candidateId && item.sha256) {
    return [{ kind: 'install-approved-skill', sourceId: item.sourceId, candidateId: item.candidateId, sha256: item.sha256, label: `Install ${item.title} as untrusted` }];
  }
  if (item.discoveryType === 'signed-pack' && item.source) {
    return [{ kind: 'preview-pack', source: item.source, ...(item.expectedDigest ? { expectedDigest: item.expectedDigest } : {}), label: `Preview ${item.title}` }];
  }
  const resource = model?.resources.find(row => row.id === item.key);
  if (!resource) return [];
  const result: TuiManagementAction[] = [];
  if (resource.kind === 'skill' && resource.trust !== 'Trusted') {
    result.push({ kind: 'trust-skill', id: resource.id, sha256: resource.sha256, label: `Trust ${resource.name} for instruction loading` });
  } else if (resource.kind !== 'skill' && resource.trust !== 'Trusted') {
    result.push({ kind: 'trust-capability', id: resource.id, sha256: resource.sha256, label: `Trust ${resource.name}` });
  } else if (resource.kind !== 'skill' && resource.activation !== 'Approved') {
    result.push({ kind: 'approve-activation', id: resource.id, sha256: resource.sha256, label: `Approve ${resource.name} for activation`,permissions:resource.permissions });
  } else if (contextHarness !== 'all') {
    const harness = model?.harnesses.find(row => row.id.toLowerCase() === contextHarness);
    const support = harness?.capabilities.find(row => row.kind === resource.kind);
    if (support?.global === 'native') result.push({ kind: 'preview-wire', id: resource.id, harness: contextHarness as NativeHarness, scope: 'global', label: `Preview global wiring to ${contextHarness}` });
    if (support?.project === 'native') result.push({ kind: 'preview-wire', id: resource.id, harness: contextHarness as NativeHarness, scope: 'project', label: `Preview project wiring to ${contextHarness}` });
  }
  return result;
}

function managementConfirmation(action: TuiManagementAction): { title: string; details: string } {
  if (action.kind === 'trust-skill') return { title: action.label, details: `Exact package: ${action.id}\nSHA-256: ${action.sha256}\nThis grants runtime trust and instruction-loading permission for this content hash only. Supporting resources and executable files remain denied.` };
  if (action.kind === 'trust-capability') return { title: action.label, details: `Exact package: ${action.id}\nSHA-256: ${action.sha256}\nThis records runtime trust for the exact content hash. Activation still requires a separate approval.` };
  if (action.kind === 'approve-activation') return { title: action.label, details: `Exact package: ${action.id}\nSHA-256: ${action.sha256}\nThis separately approves native activation of this trusted content. Review its files and permissions before confirming.\nPermissions: ${action.permissions.join(', ')}` };
  if (action.kind === 'install-approved-skill') return { title: action.label, details: `Approved source: ${action.sourceId}\nCandidate: ${action.candidateId}\nSHA-256: ${action.sha256}\nThe exact candidate is added to the private library as runtime-untrusted. This does not grant trust, sync approval, or harness wiring.` };
  if (action.kind === 'install-pack') return { title: action.label, details: `Source: ${action.source}\nReviewed pack digest: ${action.expectedDigest}\nOnly these components are imported. They remain untrusted and are not activated or wired automatically.` };
  if (action.kind === 'preview-wire') return { title: action.label, details: `${action.scope} scope · ${action.harness}\nReview the exact target paths and permissions before applying.` };
  return { title: action.label, details: `Source: ${action.source}\nReview the pack before installation. No trust or wiring is granted.` };
}

function routeTitle(route: TuiRoute): string {
  return route === 'home' ? 'Your AI workspace'
    : route === 'harnesses' ? 'AI tools'
      : route === 'library' ? 'Your library'
        : route === 'discover' ? 'Discover resources'
          : route === 'tasks' ? 'Project tasks'
          : route === 'files' ? 'Project files'
          : route === 'problems' ? 'Problems'
          : route === 'doctor' ? 'Setup and health'
          : route === 'goals' ? 'Goals and reviews' : 'Recent activity';
}

function routeItems(route: TuiRoute, model: TuiDashboardModel, unicode: boolean): TuiItem[] {
  if (route === 'home' || route === 'harnesses') return model.harnesses.map(row => harnessItem(row, unicode));
  if (route === 'library') return model.resources.map(resourceItem);
  if (route === 'discover') return [...model.discoverySources.map(approvedSourceItem), ...model.packCatalogs.map(packCatalogItem)];
  if (route === 'tasks') return model.tasks.map(taskItem);
  if (route === 'files') return [];
  if (route === 'problems') return [];
  if (route === 'doctor') return doctorItems(model);
  if (route === 'goals') return goalItems(model);
  return replayItems(model);
}

interface SearchResult {
  item: TuiItem;
  route: TuiRoute;
  index: number;
}

interface TuiFileDraft extends EditorDocument {
  id: string;
  kind: 'new' | 'existing';
  phase: 'name' | 'content' | 'discard';
  resumePhase?: 'name' | 'content';
  name: string;
  sourcePath?: string;
  sourceText: string;
  sourceVersion?: string;
  sourceRootIdentity: ProjectRootIdentity;
  externalConflict?: string;
  allowExternalConflict?: boolean;
}

interface TuiDraftReplacePreview {
  phase:'input'|'preview';
  match:ProjectSearchMatch;
  bufferId:string;
  version:string;
  replacement:string;
  before:string;
  after?:string;
  next?:EditorDocument;
}

export function buildTuiSearchIndex(model: TuiDashboardModel, unicode = true): SearchResult[] {
  const result: SearchResult[] = [];
  const add = (route: TuiRoute, items: TuiItem[]): void => items.forEach((item, index) => result.push({ item, route, index }));
  add('harnesses', model.harnesses.map(row => harnessItem(row, unicode)));
  add('library', model.resources.map(resourceItem));
  add('discover', [...model.discoverySources.map(approvedSourceItem), ...model.packCatalogs.map(packCatalogItem)]);
  add('tasks', model.tasks.map(taskItem));
  add('doctor', doctorItems(model));
  add('goals', goalItems(model));
  add('replay', replayItems(model));
  return result;
}

export function rankTuiSearchResults(query: string, results: readonly SearchResult[]): RankedMatch<SearchResult>[] {
  const fieldScore = (field: string): number => field.split(/[^\p{L}\p{N}]+/u).map(word => fuzzyScore(query, word))
    .reduce((best, score) => Math.max(best, score), Number.NEGATIVE_INFINITY);
  const literalFieldScore = (field: string): number => {
    const needle = query.trim().toLocaleLowerCase();
    const normalized = field.toLocaleLowerCase();
    const position = normalized.indexOf(needle);
    return position >= 0 ? 200 - Math.min(position, 100) : Number.NEGATIVE_INFINITY;
  };
  return results.map((item, index) => {
    const title = fieldScore(item.item.title);
    const status = literalFieldScore(item.item.status);
    const subtitle = literalFieldScore(item.item.subtitle);
    const section = literalFieldScore(routeTitle(item.route));
    const score = title > Number.NEGATIVE_INFINITY ? title + 500
      : status > Number.NEGATIVE_INFINITY ? status + 150
        : subtitle > Number.NEGATIVE_INFINITY ? subtitle + 50
          : section > Number.NEGATIVE_INFINITY ? section
            : Number.NEGATIVE_INFINITY;
    return { item, index, score };
  }).filter(row => row.score > Number.NEGATIVE_INFINITY)
    .sort((left, right) => right.score - left.score || left.index - right.index);
}

function DialogContents(props: {
  overlay: 'search' | 'palette';
  query: string;
  results: SearchResult[];
  selected: number;
  columns: number;
  rows: number;
  unicode: boolean;
}): ReturnType<typeof h> {
  const capacity = Math.max(1, Math.min(6, props.rows - 7));
  if (props.overlay === 'search') {
    const matches = rankTuiSearchResults(props.query, props.results);
    const range = visibleRange(matches.length, props.selected, capacity);
    const children: ReactElement[] = [h(SearchInput, { key: 'input', query: props.query, unicode: props.unicode })];
    if (!matches.length) children.push(h(Text, { key: 'empty', color: theme.muted, wrap: 'truncate' }, props.query ? 'No matching resources' : 'Type to search harnesses, skills, health, goals and activity'));
    for (let index = range.start; index < range.end; index++) {
      const result = matches[index]!.item;
      const active = index === props.selected;
      children.push(h(Box, { key: `${result.route}:${result.item.key}`, height: 1, flexDirection: 'row', justifyContent: 'space-between', backgroundColor: active ? theme.accentSurface : undefined },
        h(Text, { color: active ? theme.text : theme.muted, bold: active, wrap: 'truncate' }, `${active ? props.unicode ? '›' : '>' : ' '} ${result.item.title}`),
        h(Text, { color: theme.subtle, wrap: 'truncate' }, routeTitle(result.route))));
    }
    return h(FloatingDialog, { title: 'Search workspace', hint: '↑↓ move   Enter inspect   Esc close', columns: props.columns, rows: props.rows, unicode: props.unicode, children });
  }
  const children = actions.map((action, index) => h(Box, { key: action.label, height: 1, backgroundColor: index === props.selected ? theme.accentSurface : undefined },
    h(Text, { color: index === props.selected ? theme.text : theme.muted, bold: index === props.selected, wrap: 'truncate' }, `${index === props.selected ? props.unicode ? '›' : '>' : ' '} ${action.label}`)));
  return h(FloatingDialog, { title: 'Actions', hint: '↑↓ move   Enter run   Esc close', columns: props.columns, rows: props.rows, unicode: props.unicode, children });
}

function eraseLastCodePoint(value: string): string {
  return Array.from(value).slice(0, -1).join('');
}

function isControlLetter(input: string, control: boolean, letter: string): boolean {
  return control && (input.toLocaleLowerCase() === letter || input === String.fromCharCode(letter.charCodeAt(0) - 96));
}

export function TuiApp(props: TuiAppProps): ReturnType<typeof h> {
  const selectedProjectPath = props.model?.projectPath ?? props.projectPath ?? process.cwd();
  const projectRoot = taskProjectPath(props.model?.projectPath, props.projectPath, process.cwd());
  const localDataHome = props.home ?? dataHome();
  const { columns, rows } = useWindowSize();
  const mode = tuiLayoutMode({ columns, rows });
  const capabilities = detectTuiTerminalCapabilities({ columns, rows });
  const { exit } = useApp();
  const [state, dispatch] = useReducer(reduceTuiState, props.initialRoute ?? 'home', route => ({ ...initialTuiState, route }));
  const [model, setModel] = useState<TuiDashboardModel | undefined>(() => props.model);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [discoveryItems, setDiscoveryItems] = useState<TuiItem[]>([]);
  const [discoveryLoading, setDiscoveryLoading] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | undefined>();
  const [discoverySearchedSources, setDiscoverySearchedSources] = useState(0);
  const [managementOpen, setManagementOpen] = useState(false);
  const [managementIndex, setManagementIndex] = useState(0);
  const [managementBusy, setManagementBusy] = useState(false);
  const [pendingManagement, setPendingManagement] = useState<{ action: TuiManagementAction; title: string; details: string; expectedPreview?: string } | undefined>();
  const [taskDraft,setTaskDraft]=useState<string|undefined>();
  const [fileDirectory,setFileDirectory]=useState('');
  const [filePreview,setFilePreview]=useState<{path:string;text:string;focusLine?:number;focusColumn?:number}|undefined>();
  const [projectSearchOpen,setProjectSearchOpen]=useState(false);
  const [projectSearchQuery,setProjectSearchQuery]=useState('');
  const [projectSearchCase,setProjectSearchCase]=useState(false);
  const [projectSearchWhole,setProjectSearchWhole]=useState(false);
  const [projectSearchBusy,setProjectSearchBusy]=useState(false);
  const [projectSearchMatches,setProjectSearchMatches]=useState<ProjectSearchMatch[]>([]);
  const [projectSearchSelected,setProjectSearchSelected]=useState(0);
  const [projectSearchSummary,setProjectSearchSummary]=useState('Type a query, then press Enter. Disk results are revalidated before opening.');
  const [draftReplacePreview,setDraftReplacePreview]=useState<TuiDraftReplacePreview|undefined>();
  const [draftReplaceText,setDraftReplaceText]=useState('');
  const projectSearchCancel=useRef<(()=>void)|undefined>(undefined);
  const projectSearchGeneration=useRef(0);
  const [fileDrafts,setFileDrafts]=useState<TuiFileDraft[]>([]);
  const [activeFileDraftId,setActiveFileDraftId]=useState<string|undefined>();
  const [editorOpen,setEditorOpen]=useState(false);
  const fileDraft=fileDrafts.find(row=>row.id===activeFileDraftId);
  const setFileDraft=(next:TuiFileDraft|undefined|((current:TuiFileDraft|undefined)=>TuiFileDraft|undefined))=>{
    const current=fileDrafts.find(row=>row.id===activeFileDraftId);
    const resolved=typeof next==='function'?next(current):next;
    if(!resolved){
      setFileDrafts(rows=>rows.filter(row=>row.id!==activeFileDraftId));
      if(current){const fallback=fileDrafts.find(row=>row.id!==current.id);setActiveFileDraftId(fallback?.id);setEditorOpen(Boolean(fallback));}
      return;
    }
    setFileDrafts(rows=>current?rows.map(row=>row.id===current.id?resolved:row):[...rows,resolved]);
  };
  const [problemSnapshot,setProblemSnapshot]=useState<ProjectProblemsSnapshot|undefined>();
  const [problemSourceText,setProblemSourceText]=useState<string|undefined>();
  const [problemRootIdentity,setProblemRootIdentity]=useState<ProjectRootIdentity|undefined>();
  const [problemError,setProblemError]=useState<string|undefined>();
  const [problemLoading,setProblemLoading]=useState(false);
  const [problemFilter,setProblemFilter]=useState<ProblemFilter>('all');
  const [problemSort,setProblemSort]=useState<ProblemSort>('severity');
  const problemRequest=useRef(0);
  const [lspNavigation,setLspNavigation]=useState<TuiLspNavigationPanel|undefined>();
  const lspNavigationRequest=useRef(0);
  const projectRootRef=useRef(projectRoot);
  const selectedFileRef=useRef(filePreview?.path);
  projectRootRef.current=projectRoot;
  selectedFileRef.current=filePreview?.path;
  const [fileRootIdentity,setFileRootIdentity]=useState<ProjectRootIdentity|null>(()=>{
    try { return captureProjectRootIdentity(selectedProjectPath); } catch { return null; }
  });

  const closeProjectSearch=():void=>{
    projectSearchGeneration.current++;
    projectSearchCancel.current?.();
    projectSearchCancel.current=undefined;
    setProjectSearchBusy(false);
    setProjectSearchOpen(false);
  };
  const runProjectSearch=():void=>{
    const query=projectSearchQuery.trim();
    if(!query){setProjectSearchSummary('Enter a query before searching.');return;}
    if(!fileRootIdentity){setProjectSearchSummary('Selected project root unavailable; refresh Files first.');return;}
    projectSearchCancel.current?.();
    const generation=++projectSearchGeneration.current;
    let cancelled=false;
    projectSearchCancel.current=()=>{cancelled=true;};
    setProjectSearchBusy(true);setProjectSearchMatches([]);setProjectSearchSelected(0);
    setProjectSearchSummary('Starting bounded project scan…');
    void searchProjectText(projectRoot,fileRootIdentity,query,{caseSensitive:projectSearchCase,wholeWord:projectSearchWhole},{
      isCancelled:()=>cancelled,
      onProgress:progress=>{
        if(projectSearchGeneration.current===generation)setProjectSearchSummary(`Scanning ${progress.filesScanned} files · ${progress.matches} disk matches`);
      }
    }).then(result=>{
      if(projectSearchGeneration.current!==generation)return;
      const draftMatches=fileDrafts.filter(row=>row.phase==='content').flatMap(row=>searchTextBuffer(row.id,row.sourcePath??(row.name||'Untitled'),row.text,query,{caseSensitive:projectSearchCase,wholeWord:projectSearchWhole},editorDirty(row,row.sourceText),Math.max(0,200-result.matches.length)));
      const matches=[...result.matches,...draftMatches].slice(0,200);
      const skipped=Object.values(result.skipped).reduce((total,count)=>total+count,0);
      setProjectSearchMatches(matches);setProjectSearchSelected(0);
      setProjectSearchSummary(`${result.filesScanned} files · ${(result.bytesRead/1024/1024).toFixed(1)} MiB · ${result.matches.length} disk + ${draftMatches.length} buffer matches${skipped?` · ${skipped} skipped`:''}${result.truncated?' · limit reached':''}${result.cancelled?' · cancelled':''}${result.warning?` · ${result.warning}`:''}`);
      setProjectSearchBusy(false);projectSearchCancel.current=undefined;
    }).catch(error=>{
      if(projectSearchGeneration.current!==generation)return;
      setProjectSearchMatches([]);setProjectSearchSummary(cleanProjectFileDisplay(error instanceof Error?error.message:'Project search failed.'));
      setProjectSearchBusy(false);projectSearchCancel.current=undefined;
    });
  };

  const openProjectSearchMatch=(match:ProjectSearchMatch):void=>{
    if(match.source==='draft'){
      const buffer=fileDrafts.find(row=>row.id===match.bufferId);
      if(!buffer||buffer.phase!=='content') { setProjectSearchSummary('That buffer is no longer open. Run the search again.');setProjectSearchMatches([]);return; }
      const current=searchTextBuffer(buffer.id,buffer.sourcePath??(buffer.name||'Untitled'),buffer.text,projectSearchQuery,{caseSensitive:projectSearchCase,wholeWord:projectSearchWhole},editorDirty(buffer,buffer.sourceText),200).find(row=>row.line===match.line&&row.column===match.column);
      if(!current||current.version!==match.version){setProjectSearchSummary('The buffer changed after search. Run the search again.');setProjectSearchMatches([]);return;}
      const lines=buffer.text.split('\n');const cursor=lines.slice(0,match.line-1).reduce((sum,line)=>sum+Array.from(line).length+1,0)+match.column-1;
      setFileDrafts(rows=>rows.map(row=>row.id===buffer.id?{...buffer,...moveEditorCursor(buffer,cursor,false),phase:'content'}:row));
      setActiveFileDraftId(buffer.id);setEditorOpen(true);closeProjectSearch();
      dispatch({type:'route',route:'files'});dispatch({type:'focus',focus:'list'});
      return;
    }
    try{
      if(!fileRootIdentity)throw new Error('Project root unavailable. Refresh Files before opening a search result.');
      const snapshot=readProjectTextSnapshot(projectRoot,match.path,fileRootIdentity);
      if(snapshot.version!==match.version){setProjectSearchMatches([]);setProjectSearchSummary(`Disk file changed after search: ${match.path}. Run the search again.`);return;}
      const parent=match.path.includes('/')?match.path.slice(0,match.path.lastIndexOf('/')):'';
      const entries=projectFileItems(projectRoot,parent,fileRootIdentity);
      const index=entries.findIndex(item=>item.key===`text:${match.path.split('/').at(-1)}`);
      if(index<0)throw new Error('Search result is no longer in the selected project.');
      setFileDirectory(parent);setFilePreview({path:match.path,text:snapshot.text,focusLine:match.line,focusColumn:match.column});
      closeProjectSearch();dispatch({type:'route',route:'files'});dispatch({type:'select',index});dispatch({type:'focus',focus:'inspector'});
      dispatch({type:'notice',notice:`Opened disk match at ${match.path}:${match.line}:${match.column} · draft tabs preserved`});
    }catch(error){setProjectSearchMatches([]);setProjectSearchSummary(`${cleanProjectFileDisplay(error instanceof Error?error.message:'Search result is unavailable.')} Run the search again.`);}
  };
  const buildDraftReplacePreview=(match:ProjectSearchMatch,replacement:string):TuiDraftReplacePreview=>{
    if(cleanProjectFileDisplay(replacement)!==replacement||/[\r\n\0]/u.test(replacement))throw new Error('Replacement text must be a safe single-line value.');
    const buffer=fileDrafts.find(row=>row.id===match.bufferId);
    if(!buffer||buffer.phase!=='content'||!match.version)throw new Error('The selected buffer is no longer available. Search again.');
    const liveMatches=searchTextBuffer(buffer.id,buffer.sourcePath??(buffer.name||'Untitled'),buffer.text,projectSearchQuery,{caseSensitive:projectSearchCase,wholeWord:projectSearchWhole},editorDirty(buffer,buffer.sourceText),200);
    const live=liveMatches.find(row=>row.line===match.line&&row.column===match.column&&row.version===match.version);
    if(!live)throw new Error('The buffer changed after search. Search again before replacing.');
    const lines=buffer.text.split('\n');const line=lines[match.line-1];
    if(line===undefined)throw new Error('The selected line no longer exists. Search again.');
    const start=lines.slice(0,match.line-1).reduce((sum,row)=>sum+Array.from(row).length+1,0)+match.column-1;
    const points=Array.from(buffer.text);const end=start+Array.from(match.matchedText).length;
    if(points.slice(start,end).join('')!==match.matchedText)throw new Error('The selected text changed after search. Search again before replacing.');
    const next=replaceEditorRange(buffer,start,end,replacement);
    if(!editorTextWithinLimit(next.text))throw new Error('Replacement exceeds the 512 KiB draft limit; the original draft is unchanged.');
    return {phase:'preview',match,bufferId:buffer.id,version:match.version,replacement,before:line,after:next.text.split('\n')[match.line-1]??'',next};
  };

  useEffect(() => {
    setFileDirectory('');
    setFilePreview(undefined);
    try { setFileRootIdentity(captureProjectRootIdentity(selectedProjectPath)); } catch { setFileRootIdentity(null); }
  }, [selectedProjectPath]);

  const openNewEditorDraft = (): void => {
    if (fileDrafts.length >= 4) { dispatch({ type: 'notice', notice: 'Close a draft before opening another; at most four tabs are kept.' }); return; }
    try {
      if (!fileRootIdentity) throw new Error('The selected project directory is unavailable. Refresh Files before editing.');
      const identity=captureProjectRootIdentity(projectRoot);
      if(identity.dev!==fileRootIdentity.dev||identity.ino!==fileRootIdentity.ino)throw new Error('The selected project directory changed. Refresh Files before editing.');
      const id=`new:${Date.now()}:${fileDrafts.length}`;
      const row:TuiFileDraft={...initialEditorDocument(''),id,kind:'new',phase:'name',name:'',sourceText:'',sourceRootIdentity:identity};
      setFileDrafts(rows=>[...rows,row]);setActiveFileDraftId(id);setEditorOpen(true);
    } catch(error) { dispatch({type:'notice',notice:cleanProjectFileDisplay(error instanceof Error?error.message:'A project draft could not be opened.')}); }
  };

  const openExistingEditorDraft = (path:string): void => {
    try {
      if (!fileRootIdentity) throw new Error('The selected project directory is unavailable. Refresh Files before editing.');
      const identity=captureProjectRootIdentity(projectRoot);
      if(identity.dev!==fileRootIdentity.dev||identity.ino!==fileRootIdentity.ino)throw new Error('The selected project directory changed. Refresh Files before editing.');
      const snapshot=readProjectTextSnapshot(projectRoot,path,fileRootIdentity);
      const id=`existing:${path}`;
      const current=fileDrafts.find(row=>row.id===id);
      if(current){
        const changed=current.sourceVersion!==snapshot.version;
        if(changed)setFileDrafts(rows=>rows.map(row=>row.id===id?{...row,externalConflict:'The disk file changed since this draft was opened. The draft is preserved; Save As requires a different name.'}:row));
        setActiveFileDraftId(id);setEditorOpen(true);return;
      }
      if(fileDrafts.length>=4)throw new Error('Close a draft before opening another; at most four tabs are kept.');
      const row:TuiFileDraft={...initialEditorDocument(snapshot.text),id,kind:'existing',phase:'content',name:'',sourcePath:path,sourceText:snapshot.text,sourceVersion:snapshot.version,sourceRootIdentity:identity};
      setFileDrafts(rows=>[...rows,row]);setActiveFileDraftId(id);setEditorOpen(true);
    } catch(error) { dispatch({type:'notice',notice:cleanProjectFileDisplay(error instanceof Error?error.message:'The existing file could not be opened as a draft.')}); }
  };

  useEffect(() => {
    problemRequest.current++;
    setProblemSnapshot(undefined);
    setProblemSourceText(undefined);
    setProblemRootIdentity(undefined);
    setProblemError(undefined);
    setProblemLoading(false);
  }, [projectRoot, filePreview?.path, filePreview?.text]);

  useEffect(()=>{
    lspNavigationRequest.current++;
    setLspNavigation(undefined);
  },[projectRoot,filePreview?.path,filePreview?.text]);

  useEffect(() => {
    if (props.model && refreshNonce === 0) {
      setModel(props.model);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      try {
        const next = buildTuiDashboardModel(props);
        if (!cancelled) {
          setModel(next);
          if (refreshNonce > 0) dispatch({ type: 'notice', notice: 'Environment refreshed' });
        }
      } catch (error) {
        if (!cancelled) setModel({
          version: 'unknown', buildId: 'unknown', projectPath: props.projectPath ?? process.cwd(), scope: 'Project + global',
          harnesses: [], skills: [], capabilities: [], resources: [], discoverySources: [], packCatalogs: [], goals: [], audits: [], replay: [], tasks: [], capabilityCount: 0, policyProfile: 'Unknown',
          nativeDrift: { ok: false, checkedFiles: 0, driftedCount: 0, missingCount: 0 },
          error: error instanceof Error ? error.message : 'Unable to read the current environment.'
        });
      }
    }, 10);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [props.model, props.projectPath, props.home, refreshNonce]);

  useEffect(() => {
    const query = state.discoveryQuery.trim();
    if (state.route !== 'discover' || !query) {
      setDiscoveryLoading(false);
      setDiscoveryError(undefined);
      setDiscoveryItems([]);
      setDiscoverySearchedSources(0);
      return;
    }
    let cancelled = false;
    setDiscoveryLoading(true);
    const timer = setTimeout(() => {
      void searchTuiDiscovery(query, props.home).then(result => {
        if (cancelled) return;
        setDiscoveryItems(result.items);
        setDiscoveryError(result.error);
        setDiscoverySearchedSources(result.searchedSources);
        setDiscoveryLoading(false);
      }).catch(error => {
        if (cancelled) return;
        setDiscoveryError(error instanceof Error ? error.message : 'Discovery search failed.');
        setDiscoveryItems([]);
        setDiscoveryLoading(false);
      });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [state.route, state.discoveryQuery, props.home]);

  useEffect(() => {
    if (!state.notice) return;
    const timer = setTimeout(() => dispatch({ type: 'notice' }), 2200);
    return () => clearTimeout(timer);
  }, [state.notice]);

  let fileItems: TuiItem[] = [];
  let filesError: string | undefined;
  if (state.route === 'files') {
    try {
      if (!fileRootIdentity) throw new Error('The selected project directory is unavailable or changed. Refresh the workspace before using Files.');
      fileItems = projectFileItems(projectRoot, fileDirectory, fileRootIdentity);
    }
    catch (error) { filesError = cleanProjectFileDisplay(error instanceof Error ? error.message : 'Project files could not be listed safely.'); }
    if (filePreview) {
      let previewLabel = filePreview.path;
      try { previewLabel = projectFilePathLabel(projectRoot, filePreview.path); }
      catch (error) { filesError = cleanProjectFileDisplay(error instanceof Error ? error.message : 'The project file path is no longer available.'); }
      const previewLines = filePreview.text.split('\n').map((line, index) => `${filePreview.focusLine === index + 1 ? '›' : ' '} ${String(index + 1).padStart(4, ' ')}:${line}`).join('\n');
      const location = filePreview.focusLine ? `\nProblem location: line ${filePreview.focusLine}, column ${filePreview.focusColumn ?? '?'}` : '';
      fileItems = fileItems.map(item => item.key === `text:${filePreview.path.split('/').at(-1)}`
        ? { ...item, detail: `Existing file · read only · ${previewLabel}${location}\nPress e to open an in-memory editable draft. Ctrl+S creates a separate new file; the source is never overwritten.\n\n${previewLines}` }
        : item);
    }
  }
  let liveProjectIdentity: ProjectRootIdentity | null = null;
  try { liveProjectIdentity = captureProjectRootIdentity(selectedProjectPath); } catch { /* Root replacement invalidates existing diagnostics. */ }
  const selectedFileHasDirtyBuffer=Boolean(filePreview&&fileDrafts.some(row=>row.kind==='existing'&&row.sourcePath===filePreview.path&&editorDirty(row,row.sourceText)));
  const currentProblemSnapshot = problemsMatchDocument(problemSnapshot, problemSourceText, projectRoot, filePreview?.path, filePreview?.text, problemRootIdentity, liveProjectIdentity, selectedFileHasDirtyBuffer) ? problemSnapshot : undefined;
  const allProblems = currentProblemSnapshot?.diagnostics ?? [];
  const visibleProblems = filterAndSortProblems(allProblems, problemFilter, problemSort);
  const problemItems = visibleProblems.map(projectProblemItem);
  const problemCounts = projectProblemCounts(allProblems);
  const problemSubheading = problemLoading ? 'Querying the approved language server…'
    : currentProblemSnapshot ? `${currentProblemSnapshot.filePath} · ${currentProblemSnapshot.server} · ${diagnosticFreshnessLabel(currentProblemSnapshot.freshness)} · ${problemFilter} · sort ${problemSort}`
      : selectedFileHasDirtyBuffer ? 'Diagnostics unavailable for this unsaved buffer; the LSP service currently reads disk files only.' : problemError ?? 'Open a text file in Files, then press r. Only approved language servers run.';
  const items = model ? state.route === 'files' ? fileItems : state.route === 'problems' ? problemItems : routeItems(state.route, model, capabilities.unicode) : [];
  const localResourceSnapshot = useMemo(() => {
    if (state.route !== 'library' || !model) return { rows: [], unavailable: false };
    try {
      const rows = state.libraryQuery.trim()
        ? searchTuiLocalResourceMetadata(state.libraryQuery, projectRoot, localDataHome)
        : listTuiLocalResourceMetadata(projectRoot, localDataHome);
      return { rows, unavailable: false };
    } catch {
      return { rows: [], unavailable: true };
    }
  }, [state.route, state.libraryQuery, projectRoot, localDataHome, model]);
  const localMetadataItems = localResourceSnapshot.unavailable ? [{
    key: 'local-resource-metadata-unavailable', title: 'Local context metadata unavailable', status: 'Read failed',
    subtitle: 'Personal/project metadata only', detail: 'Local context and memory metadata could not be read. No content was shown or loaded.',
    tone: 'warning' as const, kind: 'context'
  }] : localResourceSnapshot.rows.map(localResourceMetadataItem);
  const libraryItems = [
    ...filterTuiLibraryItems(items, { query: state.libraryQuery, kind: state.libraryKind, harness: state.libraryHarness, sort: state.librarySort }),
    ...filterTuiLibraryItems(localMetadataItems, { query: '', kind: state.libraryKind, harness: state.libraryHarness, sort: state.librarySort })
  ];
  const discoveredItems = state.discoveryQuery.trim()
    ? discoveryLoading ? [{ key: 'discovery-loading', title: 'Searching approved sources', status: 'In progress', subtitle: 'Search runs only against registered sources and verified catalogues', detail: '', tone: 'muted' as const }]
      : [...discoveryItems, ...(discoveryError ? [{ key: 'discovery-error', title: 'Some search results are unavailable', status: 'Partial results', subtitle: 'Other returned results remain inspectable', detail: discoveryError, tone: 'warning' as const }] : [])]
    : items;
  const contentItems = state.route === 'home' ? []
    : state.route === 'library' ? libraryItems
      : state.route === 'discover' ? discoveredItems : items;
  const searchResults = model ? buildTuiSearchIndex(model, capabilities.unicode) : [];
  const rankedSearch = rankTuiSearchResults(state.query, searchResults);
  const total = state.overlay === 'palette' ? actions.length : rankedSearch.length;
  const currentIndex = Math.min(state.selected, Math.max(0, contentItems.length - 1));
  const current = contentItems[currentIndex];
  const managementActions = managementActionsFor(current, model, state.contextHarness);

  const refresh = (): void => {
    setModel(undefined);
    setRefreshNonce(value => value + 1);
    dispatch({ type: 'notice' });
  };

  const refreshProblems = (): void => {
    const filePath = selectedFileRef.current;
    if (!filePath) {
      setProblemSnapshot(undefined);
      setProblemSourceText(undefined);
      setProblemRootIdentity(undefined);
      setProblemError('Open a text file in Files first. This view queries one selected project file only.');
      dispatch({ type: 'notice', notice: 'Choose a file in Files before refreshing diagnostics' });
      return;
    }
    if(fileDrafts.some(row=>row.kind==='existing'&&row.sourcePath===filePath&&editorDirty(row,row.sourceText))){
      setProblemSnapshot(undefined);setProblemSourceText(undefined);setProblemRootIdentity(undefined);setProblemError('Diagnostics unavailable for this unsaved buffer; the approved LSP query reads disk files only.');
      dispatch({type:'notice',notice:'Save As or discard the draft before refreshing diagnostics'});return;
    }
    if (problemLoading) return;
    const projectPath = projectRootRef.current;
    const requestId = ++problemRequest.current;
    setProblemSnapshot(undefined);
    setProblemSourceText(undefined);
    setProblemRootIdentity(undefined);
    setProblemError(undefined);
    setProblemLoading(true);
    let requestText: string;
    let requestRootIdentity: ProjectRootIdentity;
    try {
      if (!fileRootIdentity) throw new Error('The selected project directory changed. Refresh before querying diagnostics.');
      const identity = captureProjectRootIdentity(projectPath);
      if (identity.dev !== fileRootIdentity.dev || identity.ino !== fileRootIdentity.ino) throw new Error('The selected project directory changed. Refresh before querying diagnostics.');
      requestRootIdentity = identity;
      requestText = readProjectTextFile(projectPath, filePath, fileRootIdentity);
    } catch (error) {
      setProblemError(cleanProjectFileDisplay(error instanceof Error ? error.message : 'The selected project file is unavailable.'));
      setProblemLoading(false);
      return;
    }
    void queryProjectProblems(projectPath, filePath, props.home ?? dataHome()).then(snapshot => {
      if (problemRequest.current !== requestId || projectRootRef.current !== projectPath || selectedFileRef.current !== filePath) return;
      if (!fileRootIdentity) throw new Error('The selected project directory changed during diagnostics.');
      const identity = captureProjectRootIdentity(projectPath);
      if (identity.dev !== fileRootIdentity.dev || identity.ino !== fileRootIdentity.ino || readProjectTextFile(projectPath, filePath, fileRootIdentity) !== requestText) {
        throw new Error('The project file changed during diagnostics; stale results were cleared. Refresh again.');
      }
      setProblemSnapshot(snapshot);
      setProblemSourceText(requestText);
      setProblemRootIdentity(requestRootIdentity);
      if (snapshot.freshness === 'unavailable') setProblemError('The approved language server did not provide current diagnostics for this file.');
    }).catch(error => {
      if (problemRequest.current !== requestId || projectRootRef.current !== projectPath || selectedFileRef.current !== filePath) return;
      setProblemSnapshot(undefined);
      setProblemSourceText(undefined);
      setProblemRootIdentity(undefined);
      setProblemError(cleanProjectFileDisplay(error instanceof Error ? error.message : 'Diagnostics are unavailable.'));
    }).finally(() => {
      if (problemRequest.current === requestId) setProblemLoading(false);
    });
  };

  const openProblemLocation = (item: TuiItem): void => {
    if (!item.problemLocation) return;
    try {
      if (!fileRootIdentity || !problemSnapshot || problemSourceText === undefined || !problemRootIdentity) throw new Error('Diagnostics are stale. Refresh before opening a problem location.');
      const { file, line, character } = item.problemLocation;
      const liveIdentity = captureProjectRootIdentity(projectRoot);
      const text = readProjectTextFile(projectRoot, file, fileRootIdentity);
      if (!problemsMatchDocument(problemSnapshot, problemSourceText, projectRoot, file, text, problemRootIdentity, liveIdentity)) {
        setProblemSnapshot(undefined);
        setProblemSourceText(undefined);
        setProblemRootIdentity(undefined);
        setProblemError('The project file changed after diagnostics were queried. Refresh Problems before navigating.');
        dispatch({ type: 'notice', notice: 'Stale diagnostic discarded; refresh Problems' });
        return;
      }
      const parent = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
      const basename = file.split('/').at(-1);
      const entries = projectFileItems(projectRoot, parent, fileRootIdentity);
      const index = entries.findIndex(entry => entry.key === `text:${basename}`);
      if (index < 0) throw new Error('The diagnostic file is no longer visible in this project.');
      setFileDirectory(parent);
      setFilePreview({ path: file, text, ...(line === null ? {} : { focusLine: line + 1 }), ...(character === null ? {} : { focusColumn: character + 1 }) });
      dispatch({ type: 'route', route: 'files' });
      dispatch({ type: 'select', index });
      dispatch({ type: 'focus', focus: 'inspector' });
      dispatch({ type: 'inspector-scroll', delta: Math.max(0, (line ?? 0) + 10) });
    } catch (error) {
      dispatch({ type: 'notice', notice: cleanProjectFileDisplay(error instanceof Error ? error.message : 'The problem location could not be opened safely.') });
    }
  };

  const requestLspNavigation = (operation:LspNavigationOperation):void=>{
    if(!filePreview){dispatch({type:'notice',notice:'Open a saved text file in Files before using language-server navigation.'});return;}
    const filePath=filePreview.path;const line=Math.max(0,(filePreview.focusLine??1)-1);const character=Math.max(0,(filePreview.focusColumn??1)-1);
    let identity:ProjectRootIdentity;
    try{
      if(!fileRootIdentity)throw new Error('The project root is unavailable. Refresh Files first.');
      identity=captureProjectRootIdentity(projectRoot);
      if(identity.dev!==fileRootIdentity.dev||identity.ino!==fileRootIdentity.ino)throw new Error('The project root changed. Refresh Files first.');
      const disk=readProjectTextSnapshot(projectRoot,filePath,fileRootIdentity);
      if(disk.text!==filePreview.text)throw new Error('The saved file changed since it was opened. Reopen it before querying.');
      if(fileDrafts.some(row=>row.kind==='existing'&&row.sourcePath===filePath&&editorDirty(row,row.sourceText)))throw new Error('This file has an unsaved draft. Save As or discard it before querying the saved file.');
    }catch(error){
      const message=error instanceof Error?error.message:'The saved file is unavailable.';
      lspNavigationRequest.current++;
      setLspNavigation({operation,filePath,line,character,loading:false,error:cleanProjectFileDisplay(message),locations:[],selected:0,textOffset:0,rootIdentity:fileRootIdentity??{dev:0n,ino:0n}});
      return;
    }
    const requestId=++lspNavigationRequest.current;const projectPath=projectRoot;
    dispatch({type:'notice'});
    setLspNavigation({operation,filePath,line,character,loading:true,locations:[],selected:0,textOffset:0,rootIdentity:identity});
    void queryProjectLspNavigation({projectPath,expectedRoot:identity,filePath,operation,line,character,home:props.home??dataHome()}).then(result=>{
      if(lspNavigationRequest.current!==requestId||projectRootRef.current!==projectPath||selectedFileRef.current!==filePath)return;
      const live=captureProjectRootIdentity(projectPath);
      if(live.dev!==identity.dev||live.ino!==identity.ino)throw new Error('The project changed during the language-server request.');
      const source=readProjectTextSnapshot(projectPath,filePath,identity);
      if(source.version!==result.sourceVersion)throw new Error('The saved file changed during the language-server request.');
      setLspNavigation({operation,filePath,line,character,loading:false,result,locations:result.locations,selected:0,textOffset:0,rootIdentity:identity});
    }).catch(error=>{
      if(lspNavigationRequest.current!==requestId||projectRootRef.current!==projectPath||selectedFileRef.current!==filePath)return;
      const detail=error instanceof Error?error.message:'';
      const message=/approved|registered|executable.*PATH/iu.test(detail)?'No approved language server is available for this file.'
        :/changed|stale/iu.test(detail)?'The saved file or project changed. Reopen it and retry.'
          :/timed out/iu.test(detail)?'The language server timed out; no result was used.'
            :'Language-server navigation is unavailable or returned an unsafe result.';
      setLspNavigation({operation,filePath,line,character,loading:false,error:message,locations:[],selected:0,textOffset:0,rootIdentity:identity});
    });
  };

  const openLspNavigationLocation=(panel:TuiLspNavigationPanel,location:LspNavigationLocation):void=>{
    try{
      if(panel.result)readCurrentLspNavigationTarget(projectRoot,panel.rootIdentity,{file:panel.result.sourceFile,line:panel.line,character:panel.character,version:panel.result.sourceVersion});
      const text=readCurrentLspNavigationTarget(projectRoot,panel.rootIdentity,location);
      const slash=location.file.lastIndexOf('/');const directory=slash<0?'':location.file.slice(0,slash);
      const entries=projectFileItems(projectRoot,directory,panel.rootIdentity);const name=location.file.slice(slash+1);
      const index=entries.findIndex(item=>item.key===`text:${name}`);if(index<0)throw new Error('The saved target is no longer listed in the selected project.');
      setFileDirectory(directory);setFilePreview({path:location.file,text,focusLine:location.line+1,focusColumn:location.character+1});
      setLspNavigation(undefined);dispatch({type:'select',index});dispatch({type:'focus',focus:'inspector'});dispatch({type:'notice',notice:`Opened saved LSP location ${location.file}:${location.line+1}:${location.character+1}`});
    }catch(error){
      setLspNavigation({...panel,loading:false,error:cleanProjectFileDisplay(error instanceof Error?error.message:'The language-server location is stale.'),locations:[],selected:0,textOffset:0});
    }
  };

  const previewSignature = (preview: ReturnType<typeof previewCapabilityWiring>): string => JSON.stringify({
    target: preview.target, destinations: preview.destinations, permissions: preview.permissions,
    health: preview.health
  });

  const chooseManagementAction = async (action: TuiManagementAction): Promise<void> => {
    setManagementBusy(true);
    try {
      if (action.kind === 'preview-wire') {
        const baseDir = action.scope === 'project' ? props.projectPath ?? process.cwd() : process.env.HOME ?? process.cwd();
        const preview = previewCapabilityWiring(action.id, action.harness, baseDir, props.home ?? dataHome(), action.scope);
        if (!preview.health.ok) throw new Error(`Configuration health rejected this operation: ${preview.health.checks.filter(check => !check.passed).map(check => `${check.check}: ${check.detail}`).join('; ')}`);
        const details = [
          `Exact resource: ${action.id}`,
          `Harness: ${action.harness} · ${action.scope} scope`,
          `Target: ${preview.target}`,
          `Writes: ${preview.destinations.map(destination => `${destination.path} (${destination.existed ? 'replace' : 'create'}, ${destination.bytes} bytes)`).join(' · ')}`,
          `Permissions: ${preview.permissions.join(', ')}`,
          `Configuration health: ${preview.health.ok ? 'passed' : 'failed'}`
        ].join('\n');
        setPendingManagement({ action, title: action.label, details, expectedPreview: previewSignature(preview) });
      } else if (action.kind === 'preview-pack') {
        const preview = await previewOnlinePack(action.source, { home: props.home ?? dataHome() });
        if (action.expectedDigest && preview.packDigest !== action.expectedDigest) throw new Error('The pack content does not match the signed catalogue digest; installation is blocked.');
        const byKind = Object.entries(preview.byKind).map(([kind, count]) => `${kind} ${count}`).join(' · ');
        const components = preview.components.slice(0, 10).map(component => `${component.kind} · ${component.name} · ${component.sha256.slice(0, 12)}`).join('\n');
        setPendingManagement({
          action: { kind: 'install-pack', source: action.source, expectedDigest: preview.packDigest, label: `Install reviewed pack ${preview.packName}` },
          title: `Install reviewed pack ${preview.packName}`,
          details: `Pack: ${preview.packName} · ${preview.sourceType}\nComponents: ${preview.componentCount}${byKind ? ` · ${byKind}` : ''}\nDigest: ${preview.packDigest}${preview.signature ? `\nSignature: ${preview.signature.verified ? 'verified' : 'not verified'} · ${preview.signature.reason}` : ''}\nAutomatic trust: ${preview.automaticTrust ? 'yes' : 'no'} · automatic wiring: ${preview.automaticWiring ? 'yes' : 'no'}\n${components}${preview.components.length > 10 ? `\n… ${preview.components.length - 10} more components` : ''}\nInstall creates untrusted records only; later review and activation remain separate.`,
        });
      } else {
        setPendingManagement({ action, ...managementConfirmation(action) });
      }
      setManagementOpen(false);
    } catch (error) {
      dispatch({ type: 'notice', notice: error instanceof Error ? error.message : 'The operation could not be previewed.' });
    } finally {
      setManagementBusy(false);
    }
  };

  const confirmManagementAction = async (): Promise<void> => {
    if (!pendingManagement || managementBusy) return;
    const { action } = pendingManagement;
    setManagementBusy(true);
    try {
      let notice = 'Operation complete';
      if (action.kind === 'trust-skill') { trustSkill(action.id, props.home); notice = `Trusted ${action.label.replace(/^Trust /, '')} for instruction loading`; }
      else if (action.kind === 'trust-capability') { trustCapability(action.id, props.home); notice = 'Exact content hash trusted'; }
      else if (action.kind === 'approve-activation') { approveCapabilityActivation(action.id, props.home); notice = 'Activation approved for exact content hash'; }
      else if (action.kind === 'install-approved-skill') {
        const installed = await installApprovedSkill(action.sourceId, action.candidateId, props.home);
        if (installed.sha256 !== action.sha256) throw new Error(`Installed candidate hash differed from the reviewed result (${installed.sha256.slice(0, 16)}). The package remains untrusted; inspect library state before any further action.`);
        notice = `${installed.name} installed as runtime-untrusted`;
      } else if (action.kind === 'install-pack') {
        const installed = await installOnlinePack(action.source, { home: props.home ?? dataHome(), expectedDigest: action.expectedDigest });
        notice = `${installed.packName} installed · ${installed.components.length} components remain untrusted`;
      } else if (action.kind === 'preview-wire') {
        const baseDir = action.scope === 'project' ? props.projectPath ?? process.cwd() : process.env.HOME ?? process.cwd();
        const fresh = previewCapabilityWiring(action.id, action.harness, baseDir, props.home ?? dataHome(), action.scope);
        if (previewSignature(fresh) !== pendingManagement.expectedPreview) throw new Error('The target configuration changed since preview. Reopen the action and review a fresh preview.');
        wireCapability(action.id, action.harness, baseDir, props.home, action.scope);
        notice = `Wired to ${action.harness} · ${action.scope}`;
      }
      setPendingManagement(undefined);
      refresh();
      dispatch({ type: 'notice', notice });
    } catch (error) {
      setPendingManagement(undefined);
      refresh();
      dispatch({ type: 'notice', notice: error instanceof Error ? error.message : 'The operation failed.' });
    } finally {
      setManagementBusy(false);
    }
  };

  useInput((input, key) => {
    if (fileDraft && editorOpen) {
      if(isControlLetter(input,key.ctrl,'o')){setEditorOpen(false);dispatch({type:'focus',focus:'list'});dispatch({type:'notice',notice:'Draft kept open; select another file and press e to open a tab'});return;}
      if (key.ctrl && (key.pageUp || key.pageDown)) {
        const index=fileDrafts.findIndex(row=>row.id===fileDraft.id);
        const next=nextEditorTabIndex(index,fileDrafts.length,key.pageUp?-1:1);
        if(next!==null&&fileDrafts.length>1)setActiveFileDraftId(fileDrafts[next]!.id);
        return;
      }
      if (fileDraft.phase === 'discard') {
        if (input.toLowerCase() === 'y') { setFileDraft(undefined); dispatch({ type: 'notice', notice: 'Unsaved editor draft discarded' }); }
        else if (input.toLowerCase() === 'n' || key.escape) { const phase=fileDraft.resumePhase??'content'; const {resumePhase:_resume,...rest}=fileDraft; setFileDraft({...rest,phase}); }
        return;
      }
      if (key.escape || isControlLetter(input,key.ctrl,'w')) {
        if (editorCloseDecision(fileDraft,fileDraft.sourceText)==='confirm-discard') setFileDraft({ ...fileDraft, phase: 'discard', resumePhase: fileDraft.phase });
        else setFileDraft(undefined);
        return;
      }
      if (fileDraft.phase === 'name') {
        if (key.backspace || key.delete) { setFileDraft({ ...fileDraft, name: Array.from(fileDraft.name).slice(0, -1).join('') }); return; }
        if (key.return) {
          try { setFileDraft({ ...fileDraft, name: validateProjectTextFileName(fileDraft.name), phase: 'content' }); }
          catch (error) { dispatch({ type: 'notice', notice: cleanProjectFileDisplay(error instanceof Error ? error.message : 'Choose a supported text file name.') }); }
          return;
        }
        if (!key.ctrl && !key.meta && input && cleanProjectFileDisplay(input) === input && !input.includes('/') && !input.includes('\\')) setFileDraft({ ...fileDraft, name: `${fileDraft.name}${input}` });
        return;
      }
      if (isControlLetter(input,key.ctrl,'s')) {
        try {
          if (!fileRootIdentity || fileRootIdentity.dev!==fileDraft.sourceRootIdentity.dev || fileRootIdentity.ino!==fileDraft.sourceRootIdentity.ino) throw new Error('The project root changed; this draft remains open but cannot be saved there.');
          if(fileDraft.kind==='existing'&&!fileDraft.allowExternalConflict){
            const latest=readProjectTextSnapshot(projectRoot,fileDraft.sourcePath!,fileDraft.sourceRootIdentity);
            if(latest.version!==fileDraft.sourceVersion) {
              setFileDraft({...fileDraft,externalConflict:'The source file changed on disk. Your draft is intact. Press Ctrl+R to save as a separate new file.'});
              dispatch({type:'notice',notice:'External change detected; draft preserved'});return;
            }
          }
          if(!fileDraft.name.trim()) { setFileDraft({...fileDraft,phase:'name'}); return; }
          const destinationDirectory=fileDraft.kind==='existing'&&fileDraft.sourcePath?.includes('/')?fileDraft.sourcePath.slice(0,fileDraft.sourcePath.lastIndexOf('/')):fileDirectory;
          const destination=childProjectPath(destinationDirectory,fileDraft.name.trim());
          if(fileDraft.kind==='existing'&&destination===fileDraft.sourcePath)throw new Error('Save As needs a different name from the source file; existing files are never replaced.');
          const path = createProjectTextFile(projectRoot, destinationDirectory, fileDraft.name.trim(), fileDraft.text, fileDraft.sourceRootIdentity);
          const saved = readProjectTextFile(projectRoot, path, fileDraft.sourceRootIdentity);
          setFilePreview({ path, text: saved });
          setFileDraft(undefined);
          refresh();
          dispatch({ type: 'notice', notice: `Created ${cleanProjectFileDisplay(path)} · existing files are never replaced` });
        } catch (error) {
          dispatch({ type: 'notice', notice: cleanProjectFileDisplay(error instanceof Error ? error.message : 'Could not create the new file.') });
        }
        return;
      }
      if (isControlLetter(input,key.ctrl,'r')) {
        setFileDraft({ ...fileDraft, phase: 'name', name: '', allowExternalConflict: fileDraft.kind==='existing' || fileDraft.allowExternalConflict === true });
        return;
      }
      if (isControlLetter(input,key.ctrl,'z')) { setFileDraft({ ...fileDraft, ...undoEditorDocument(fileDraft) }); return; }
      if (isControlLetter(input,key.ctrl,'y')) { setFileDraft({ ...fileDraft, ...redoEditorDocument(fileDraft) }); return; }
      if (isControlLetter(input,key.ctrl,'a')) { setFileDraft({ ...fileDraft, ...selectEditorAll(fileDraft) }); return; }
      const points=Array.from(fileDraft.text);
      if(key.leftArrow){setFileDraft({...fileDraft,...moveEditorCursor(fileDraft,fileDraft.cursor-1,key.shift)});return;}
      if(key.rightArrow){setFileDraft({...fileDraft,...moveEditorCursor(fileDraft,fileDraft.cursor+1,key.shift)});return;}
      if(key.upArrow||key.downArrow){setFileDraft({...fileDraft,...moveEditorVertical(fileDraft,key.upArrow?-1:1,key.shift)});return;}
      if(key.home||key.end){
        const before=points.slice(0,fileDraft.cursor).join('');const lineStart=before.lastIndexOf('\n')+1;
        const after=points.slice(fileDraft.cursor).join('');const endOffset=after.indexOf('\n');const lineEnd=endOffset<0?points.length:fileDraft.cursor+endOffset;
        setFileDraft({...fileDraft,...moveEditorCursor(fileDraft,key.home?lineStart:lineEnd,key.shift)});return;
      }
      let next:EditorDocument|undefined;
      if(key.backspace){
        const selected=editorSelection(fileDraft);
        next=selected?editEditorDocument(fileDraft,''):fileDraft.cursor>0?editEditorDocument({...fileDraft,cursor:fileDraft.cursor-1,selectionAnchor:null},''):undefined;
      } else if(key.delete){
        const selected=editorSelection(fileDraft);
        next=selected?editEditorDocument(fileDraft,''):fileDraft.cursor<points.length?editEditorDocument(fileDraft,''):undefined;
      } else {
        const inserted=key.return?'\n':key.tab?'\t':input;
        if(inserted&&!key.ctrl&&!key.meta&&cleanProjectFileDisplay(inserted)===inserted)next=editEditorDocument(fileDraft,inserted);
      }
      if(next){
        if(!editorTextWithinLimit(next.text)){dispatch({type:'notice',notice:'Draft is limited to 524288 UTF-8 bytes; edit rejected and existing draft preserved.'});return;}
        setFileDraft({...fileDraft,...next});
      }
      return;
    }
    if(lspNavigation){
      if(key.escape){lspNavigationRequest.current++;setLspNavigation(undefined);return;}
      if(key.upArrow||key.downArrow){
        if(lspNavigation.locations.length)setLspNavigation(value=>value?{...value,selected:Math.max(0,Math.min(value.locations.length-1,value.selected+(key.upArrow?-1:1)))}:value);
        else if(lspNavigation.result?.text){
          const lineCount=lspNavigation.result.text.split('\n').filter(line=>line.length>0).length;
          setLspNavigation(value=>value?{...value,textOffset:Math.max(0,Math.min(Math.max(0,lineCount-1),(value.textOffset??0)+(key.upArrow?-1:1)))}:value);
        }
        return;
      }
      if(key.return&&lspNavigation.result&&lspNavigation.locations[lspNavigation.selected]){
        openLspNavigationLocation(lspNavigation,lspNavigation.locations[lspNavigation.selected]!);return;
      }
      return;
    }
    if(taskDraft!==undefined){
      if(key.escape){setTaskDraft(undefined);dispatch({type:'notice',notice:'New task cancelled'});return;}
      if(key.backspace||key.delete){setTaskDraft(value=>Array.from(value??'').slice(0,-1).join(''));return;}
      if(key.return){
        try{
          createProjectTask(taskDraft,taskProjectPath(model?.projectPath,props.projectPath,process.cwd()),props.home??dataHome());
          setTaskDraft(undefined);refresh();dispatch({type:'notice',notice:'Project task added'});
        }catch(error){dispatch({type:'notice',notice:taskDisplayText(error instanceof Error?error.message:'Task could not be added.')});}
        return;
      }
      if(!key.ctrl&&!key.meta&&input&&!key.tab)setTaskDraft(value=>`${value??''}${input}`);
      return;
    }
    if(draftReplacePreview){
      if(key.escape||(draftReplacePreview.phase==='preview'&&input.toLowerCase()==='n')){setDraftReplacePreview(undefined);setDraftReplaceText('');return;}
      if(draftReplacePreview.phase==='input'){
        if(key.backspace||key.delete){setDraftReplaceText(value=>Array.from(value).slice(0,-1).join(''));return;}
        if(key.return){
          try{setDraftReplacePreview(buildDraftReplacePreview(draftReplacePreview.match,draftReplaceText));}
          catch(error){setProjectSearchSummary(cleanProjectFileDisplay(error instanceof Error?error.message:'Replacement preview unavailable.'));setDraftReplacePreview(undefined);}
          return;
        }
        if(!key.ctrl&&!key.meta&&input&&!key.tab&&cleanProjectFileDisplay(input)===input&&!/[\r\n]/u.test(input))setDraftReplaceText(value=>value.length<4096?`${value}${input}`:value);
        return;
      }
      if(input.toLowerCase()==='y'&&draftReplacePreview.next){
        try{
          const fresh=buildDraftReplacePreview(draftReplacePreview.match,draftReplacePreview.replacement);
          if(!fresh.next)throw new Error('Replacement preview is unavailable.');
          const buffer=fileDrafts.find(row=>row.id===draftReplacePreview.bufferId);
          if(!buffer)throw new Error('The buffer was closed; no replacement was applied.');
          setFileDrafts(rows=>rows.map(row=>row.id===buffer.id?{...buffer,...fresh.next}:row));
          setActiveFileDraftId(buffer.id);setEditorOpen(true);setDraftReplacePreview(undefined);setDraftReplaceText('');
          setProjectSearchMatches([]);setProjectSearchSummary('One match was replaced in the in-memory draft only. Search again to inspect results.');
          closeProjectSearch();dispatch({type:'route',route:'files'});dispatch({type:'notice',notice:'Replaced one match in the draft · disk file unchanged'});
        }catch(error){setDraftReplacePreview(undefined);setProjectSearchSummary(cleanProjectFileDisplay(error instanceof Error?error.message:'Replacement was not applied.'));}
        return;
      }
      return;
    }
    if(projectSearchOpen){
      if(key.escape){closeProjectSearch();return;}
      if(key.ctrl&&input.toLowerCase()==='c'){
        if(projectSearchBusy){projectSearchCancel.current?.();setProjectSearchSummary('Cancelling bounded search…');}
        else closeProjectSearch();
        return;
      }
      if(projectSearchBusy)return;
      if(key.ctrl&&input.toLowerCase()==='i'){setProjectSearchCase(value=>!value);setProjectSearchMatches([]);setProjectSearchSummary('Case option changed. Press Enter to search.');return;}
      if(key.ctrl&&input.toLowerCase()==='w'){setProjectSearchWhole(value=>!value);setProjectSearchMatches([]);setProjectSearchSummary('Whole-word option changed. Press Enter to search.');return;}
      if(key.upArrow||key.downArrow){if(projectSearchMatches.length)setProjectSearchSelected(value=>Math.max(0,Math.min(projectSearchMatches.length-1,value+(key.upArrow?-1:1))));return;}
      if(key.pageUp||key.pageDown){if(projectSearchMatches.length)setProjectSearchSelected(value=>Math.max(0,Math.min(projectSearchMatches.length-1,value+(key.pageUp?-5:5))));return;}
      if(key.return){
        if(projectSearchMatches.length&&!projectSearchBusy)openProjectSearchMatch(projectSearchMatches[projectSearchSelected]!);
        else if(!projectSearchBusy)runProjectSearch();
        return;
      }
      if(isControlLetter(input,key.ctrl,'r')&&projectSearchMatches.length){
        const match=projectSearchMatches[projectSearchSelected]!;
        if(match.source!=='draft'){setProjectSearchSummary('Disk matches are read-only. Open a draft to preview a one-match replacement.');return;}
        setDraftReplaceText('');setDraftReplacePreview({phase:'input',match,bufferId:match.bufferId!,version:match.version??'',replacement:'',before:match.lineText});return;
      }
      if(key.backspace||key.delete){setProjectSearchQuery(value=>Array.from(value).slice(0,-1).join(''));setProjectSearchMatches([]);setProjectSearchSummary('Query changed. Press Enter to search.');return;}
      if(!key.ctrl&&!key.meta&&input&&!key.tab&&!key.upArrow&&!key.downArrow){
        if(cleanProjectFileDisplay(input)!==input)return;
        setProjectSearchQuery(value=>`${value}${input}`);setProjectSearchMatches([]);setProjectSearchSummary('Query changed. Press Enter to search.');return;
      }
      return;
    }
    if (pendingManagement) {
      if (key.escape || input.toLowerCase() === 'n') { setPendingManagement(undefined); return; }
      if (input.toLowerCase() === 'y') { void confirmManagementAction(); return; }
      return;
    }
    if (managementOpen) {
      if (key.escape) { setManagementOpen(false); return; }
      if (key.upArrow) { setManagementIndex(value => managementActions.length ? (value - 1 + managementActions.length) % managementActions.length : 0); return; }
      if (key.downArrow) { setManagementIndex(value => managementActions.length ? (value + 1) % managementActions.length : 0); return; }
      if (key.return && managementActions[managementIndex]) { void chooseManagementAction(managementActions[managementIndex]!); return; }
      return;
    }
    if (state.overlay) {
      if (key.escape) { dispatch({ type: 'overlay', overlay: null }); return; }
      if (state.overlay === 'palette') {
        if (key.upArrow) { dispatch({ type: 'palette-move', delta: -1, total: actions.length }); return; }
        if (key.downArrow) { dispatch({ type: 'palette-move', delta: 1, total: actions.length }); return; }
        if (key.return) {
          const action = actions[state.paletteSelection];
          if (action?.route === 'refresh') { refresh(); dispatch({ type: 'overlay', overlay: null }); }
          else if (action) dispatch({ type: 'route', route: action.route });
          return;
        }
        return;
      }
      if (key.backspace || key.delete) { dispatch({ type: 'query', query: eraseLastCodePoint(state.query) }); return; }
      if (key.upArrow) { dispatch({ type: 'palette-move', delta: -1, total }); return; }
      if (key.downArrow) { dispatch({ type: 'palette-move', delta: 1, total }); return; }
      if (key.pageUp) { dispatch({ type: 'palette-move', delta: -5, total }); return; }
      if (key.pageDown) { dispatch({ type: 'palette-move', delta: 5, total }); return; }
      if (key.return) {
        const picked = rankedSearch[state.paletteSelection]?.item;
        if (picked) {
          if (picked.route === 'library') dispatch({ type: 'reset-library-filters' });
          if (picked.route === 'discover') dispatch({ type: 'discovery-query', query: '' });
          dispatch({ type: 'route', route: picked.route });
          const targetItems = model ? routeItems(picked.route, model, capabilities.unicode) : [];
          const targetIndex = targetItems.findIndex(item => item.key === picked.item.key);
          dispatch({ type: 'select', index: Math.max(0, targetIndex) });
          dispatch({ type: 'focus', focus: 'inspector' });
          if (picked.route === 'harnesses' && picked.item.kind === 'harness') dispatch({ type: 'context-harness', harness: picked.item.key });
        }
        return;
      }
      if (!key.ctrl && !key.meta && input && !key.tab) dispatch({ type: 'query', query: `${state.query}${input}` });
      return;
    }

    if (state.route === 'discover' && state.focus !== 'navigation') {
      if (key.backspace || key.delete) { dispatch({ type: 'discovery-query', query: eraseLastCodePoint(state.discoveryQuery) }); return; }
      if (input === '/') { dispatch({ type: 'overlay', overlay: 'search' }); return; }
      if (key.escape) {
        if (state.discoveryQuery) dispatch({ type: 'discovery-query', query: '' });
        else dispatch({ type: 'route', route: 'home' });
        return;
      }
      if (key.return) { dispatch({ type: 'focus', focus: state.focus === 'inspector' ? 'list' : 'inspector' }); return; }
      if (!key.ctrl && !key.meta && input && !key.tab && !key.upArrow && !key.downArrow) {
        dispatch({ type: 'discovery-query', query: `${state.discoveryQuery}${input}` });
        return;
      }
    }

    if (state.route === 'library' && state.libraryFiltering) {
      if (key.escape) { dispatch({ type: 'library-filtering', filtering: false }); dispatch({ type: 'library-query', query: '' }); return; }
      if (key.backspace || key.delete) { dispatch({ type: 'library-query', query: eraseLastCodePoint(state.libraryQuery) }); return; }
      if (key.return) { dispatch({ type: 'library-filtering', filtering: false }); dispatch({ type: 'focus', focus: 'list' }); return; }
      if (!key.ctrl && !key.meta && input && !key.tab && !key.upArrow && !key.downArrow) {
        dispatch({ type: 'library-query', query: `${state.libraryQuery}${input}` });
        return;
      }
    }

    if (state.route === 'files') {
      if(filePreview&&state.focus==='inspector'&&(key.upArrow||key.downArrow)){
        const lineCount=filePreview.text.split('\n').length;const currentLine=filePreview.focusLine??1;
        setFilePreview({...filePreview,focusLine:Math.max(1,Math.min(lineCount,currentLine+(key.upArrow?-1:1))),focusColumn:filePreview.focusColumn??1});return;
      }
      if(filePreview&&state.focus==='inspector'&&(key.leftArrow||key.rightArrow)){
        const lines=filePreview.text.split('\n');const currentLine=Math.max(1,Math.min(lines.length,filePreview.focusLine??1));const line=lines[currentLine-1]??'';const currentColumn=filePreview.focusColumn??1;
        setFilePreview({...filePreview,focusLine:currentLine,focusColumn:Math.max(1,Math.min(line.length+1,currentColumn+(key.leftArrow?-1:1)))});return;
      }
      if(filePreview&&state.focus==='inspector'){
        const operation:Record<string,LspNavigationOperation>={h:'hover',d:'definition',u:'references',s:'symbols',a:'code_actions',n:'prepare_rename'};
        const requested=operation[input.toLowerCase()];if(requested){requestLspNavigation(requested);return;}
      }
      if(input==='/'){
        projectSearchCancel.current?.();setProjectSearchQuery('');setProjectSearchMatches([]);setProjectSearchSelected(0);
        setProjectSearchSummary('Disk snapshot plus open buffers · Enter search · Ctrl+I case · Ctrl+W whole word');setProjectSearchOpen(true);return;
      }
      if(input==='g'||input==='G'){setFileDirectory('');setFilePreview(undefined);dispatch({type:'reset-selection'});return;}
      if ((input==='e'||input==='E') && filePreview) { openExistingEditorDraft(filePreview.path); return; }
      if (key.escape) {
        if (filePreview) setFilePreview(undefined);
        else { setFileDirectory(''); dispatch({ type: 'route', route: 'home' }); }
        return;
      }
      if (key.backspace || key.delete) {
        if (filePreview) setFilePreview(undefined);
        else if (fileDirectory) setFileDirectory(value => value.split('/').slice(0, -1).join('/'));
        return;
      }
      if (key.return && current) {
        const [kind, ...nameParts] = current.key.split(':');
        const name = nameParts.join(':');
        if (kind === 'directory') {
          try { setFileDirectory(value => childProjectPath(value, name)); setFilePreview(undefined); dispatch({ type: 'reset-selection' }); }
          catch (error) { dispatch({ type: 'notice', notice: cleanProjectFileDisplay(error instanceof Error ? error.message : 'Folder could not be opened safely.') }); }
        } else if (kind === 'text') {
          try {
            const path = childProjectPath(fileDirectory, name);
            if (!fileRootIdentity) throw new Error('The selected project directory is unavailable or changed. Refresh before previewing.');
            setFilePreview({ path, text: readProjectTextFile(projectRoot, path, fileRootIdentity) });
            dispatch({ type: 'focus', focus: 'inspector' });
          } catch (error) { setFilePreview(undefined); dispatch({ type: 'notice', notice: cleanProjectFileDisplay(error instanceof Error ? error.message : 'Text preview is unavailable.') }); }
        }
        return;
      }
    }

    if (isControlLetter(input, key.ctrl, 'c') || input === 'q' || input === 'Q') {
      const dirtyDraft=fileDrafts.find(row=>editorDirty(row,row.sourceText));
      if(dirtyDraft){setActiveFileDraftId(dirtyDraft.id);setEditorOpen(true);const resumePhase=dirtyDraft.phase==='discard'?(dirtyDraft.resumePhase??'content'):dirtyDraft.phase;setFileDraft({...dirtyDraft,phase:'discard',resumePhase});dispatch({type:'notice',notice:'A draft is unsaved; confirm discard or keep editing'});return;}
      exit(); return;
    }
    if (isControlLetter(input, key.ctrl, 'p')) { dispatch({ type: 'overlay', overlay: 'palette' }); return; }
    if (input === '/') { dispatch({ type: 'overlay', overlay: 'search' }); return; }
    if (input === 'r' || input === 'R') { if (state.route === 'problems') refreshProblems(); else refresh(); return; }
    const quickRoute=tuiRouteForQuickKey(input);
    if (quickRoute) { dispatch({ type: 'route', route: quickRoute }); return; }
    if (state.focus === 'inspector' && (input === 'a' || input === 'A') && current?.advancedDetail) {
      dispatch({ type: 'inspector-advanced', enabled: !state.inspectorAdvanced });
      return;
    }
    if (state.route === 'library') {
      if (input === 'm' || input === 'M') { setManagementIndex(0); setManagementOpen(true); return; }
      if (input === 'f' || input === 'F') { dispatch({ type: 'library-filtering', filtering: true }); dispatch({ type: 'focus', focus: 'list' }); return; }
      if (input === 't' || input === 'T') {
        const kinds = ['all', ...new Set([...(model?.resources.map(resource => resource.kind) ?? []), 'context', 'memory'])];
        const index = kinds.indexOf(state.libraryKind);
        dispatch({ type: 'library-kind', kind: kinds[(index + 1) % kinds.length]! });
        return;
      }
      if (input === 'c' || input === 'C') {
        const harnesses = ['all', ...(model?.harnesses.map(row => row.id.toLowerCase()) ?? [])];
        const index = harnesses.indexOf(state.libraryHarness);
        dispatch({ type: 'library-harness', harness: harnesses[(index + 1) % harnesses.length]! });
        return;
      }
      if (input === 's' || input === 'S') {
        const sorts: TuiLibrarySort[] = ['name', 'kind', 'recent'];
        dispatch({ type: 'library-sort', sort: sorts[(sorts.indexOf(state.librarySort) + 1) % sorts.length]! });
        return;
      }
    }
    if (state.route === 'harnesses' && (input === 'c' || input === 'C')) {
      dispatch({ type: 'context-harness', harness: current?.kind === 'harness' ? current.key : 'all' });
      return;
    }
    if (state.route === 'discover' && (input === 'm' || input === 'M')) {
      setManagementIndex(0);
      setManagementOpen(true);
      return;
    }
    if (state.route === 'problems') {
      if (input === 'f' || input === 'F') {
        const filters: ProblemFilter[] = ['all', 'error', 'warning', 'information', 'hint'];
        setProblemFilter(value => filters[(filters.indexOf(value) + 1) % filters.length]!);
        dispatch({ type: 'reset-selection' });
        return;
      }
      if (input === 's' || input === 'S') {
        setProblemSort(value => value === 'severity' ? 'file' : 'severity');
        dispatch({ type: 'reset-selection' });
        return;
      }
      if (input === 'c' || input === 'C') {
        problemRequest.current++;
        setProblemSnapshot(undefined);
        setProblemSourceText(undefined);
        setProblemRootIdentity(undefined);
        setProblemError(undefined);
        setProblemLoading(false);
        dispatch({ type: 'notice', notice: 'Problem results cleared' });
        return;
      }
      if (key.return && current?.problemLocation) { openProblemLocation(current); return; }
    }
    if(state.route==='tasks'){
      if(input==='n'||input==='N'){setTaskDraft('');dispatch({type:'notice'});return;}
      const status=taskStatusFromKey(input);
      const task=model?.tasks[currentIndex];
      if(status&&task){
        try{
          const updated=updateProjectTaskStatus(task,status,taskProjectPath(model?.projectPath,props.projectPath,process.cwd()),props.home??dataHome());
          refresh();dispatch({type:'notice',notice:updated.status===task.status?'Task already has that status':`Task marked ${updated.status.replaceAll('_',' ')}`});
        }catch(error){refresh();dispatch({type:'notice',notice:taskDisplayText(error instanceof Error?error.message:'Task could not be updated.')});}
        return;
      }
    }
    if (state.route === 'files' && (input === 'n' || input === 'N')) {
      openNewEditorDraft();
      dispatch({ type: 'notice' });
      return;
    }
    if (key.tab) {
      const sequence = ['navigation', 'list', 'inspector'] as const;
      const index = sequence.indexOf(state.focus);
      dispatch({ type: 'focus', focus: sequence[(index + (key.shift ? sequence.length - 1 : 1)) % sequence.length]! });
      return;
    }
    if (key.leftArrow || key.rightArrow) {
      const index = routes.indexOf(state.route);
      const offset = key.leftArrow ? -1 : 1;
      dispatch({ type: 'route', route: routes[(index + offset + routes.length) % routes.length]! });
      return;
    }
    if (key.home) { if (state.focus === 'inspector') dispatch({ type: 'inspector-scroll', delta: -100_000 }); else dispatch({ type: 'select', index: 0 }); return; }
    if (key.end) { if (state.focus === 'inspector') dispatch({ type: 'inspector-scroll', delta: 100_000 }); else dispatch({ type: 'select', index: contentItems.length - 1 }); return; }
    if (key.pageUp || key.pageDown) {
      if (state.focus === 'inspector') { dispatch({ type: 'inspector-scroll', delta: key.pageUp ? -10 : 10 }); return; }
      const step = Math.max(1, Math.floor((rows - 9) / (mode === 'wide' ? 2 : 1)) - 1);
      dispatch({ type: 'move', delta: key.pageUp ? -step : step, total: contentItems.length });
      return;
    }
    if (key.upArrow || input === 'k') {
      if (state.focus === 'inspector') { dispatch({ type: 'inspector-scroll', delta: -1 }); return; }
      if (state.focus === 'navigation') {
        const index = routes.indexOf(state.route);
        dispatch({ type: 'route', route: routes[(index - 1 + routes.length) % routes.length]! });
      } else dispatch({ type: 'move', delta: -1, total: contentItems.length });
      return;
    }
    if (key.downArrow || input === 'j') {
      if (state.focus === 'inspector') { dispatch({ type: 'inspector-scroll', delta: 1 }); return; }
      if (state.focus === 'navigation') {
        const index = routes.indexOf(state.route);
        dispatch({ type: 'route', route: routes[(index + 1) % routes.length]! });
      } else dispatch({ type: 'move', delta: 1, total: contentItems.length });
      return;
    }
    if (key.return) {
      if (state.route === 'harnesses' && current?.kind === 'harness') dispatch({ type: 'context-harness', harness: current.key });
      dispatch({ type: 'focus', focus: state.focus === 'inspector' ? 'list' : 'inspector' });
    }
  });

  const listRows = Math.max(1, rows - (mode === 'minimal' ? 5 : 8));
  const homeRows = Math.max(1, rows - (mode === 'minimal' ? 4 : 5) - (state.notice ? 1 : 0));
  const inspectorColumns = Math.max(30, Math.floor(Math.max(1, columns - 2) * 0.38));
  const summary = model ? state.route === 'discover'
    ? `${model.discoverySources.length} collections${model.packCatalogs.length ? ` · ${model.packCatalogs.length} verified packs` : ''}${state.discoveryQuery ? ` · ${discoverySearchedSources} searched` : ''}`
    : state.route === 'tasks' ? `${model.tasks.length} project tasks`
    : state.route === 'files' ? `${fileDirectory || '.'}${filePreview ? ' · existing file read only' : ''}`
    : state.route === 'problems' ? currentProblemSnapshot?.freshness === 'unavailable' ? 'Diagnostics unavailable' : currentProblemSnapshot ? `${problemCounts.error} errors · ${problemCounts.warning} warnings · ${problemCounts.information} info · ${problemCounts.hint} hints` : problemLoading ? 'Refreshing diagnostics' : problemError ? 'Unavailable' : 'Not queried'
    : state.route === 'home' ? '' : `${model.harnesses.length} AI tools` : 'Loading your workspace';

  return h(Box, { width: Math.max(1, columns), height: Math.max(1, rows), flexDirection: 'column', backgroundColor: theme.background, paddingX: columns > 4 ? 1 : 0, overflow: 'hidden' },
    h(AppHeader, { ...(model ? { model } : {}), columns: Math.max(1, columns - 2), unicode: capabilities.unicode }),
    h(NavigationBar, { route: state.route, focus: state.focus, mode, columns: Math.max(1, columns - 2), unicode: capabilities.unicode }),
    model && mode !== 'minimal' ? h(WorkspaceScope, { model, columns: Math.max(1, columns - 2), mode, contextHarness: state.contextHarness }) : null,
    state.route !== 'home' ? h(Box, { height: 1, flexDirection: 'row', justifyContent: 'space-between', marginTop: mode === 'minimal' ? 0 : 1 },
      h(Text, { color: theme.text, bold: true, wrap: 'truncate' }, routeTitle(state.route)),
      h(Text, { color: theme.muted, wrap: 'truncate' }, summary)) : null,
    taskDraft!==undefined?h(Box,{height:1,flexDirection:'row',marginTop:1},h(Text,{color:theme.accent,bold:true,wrap:'truncate'},`New project task: ${taskDisplayText(taskDraft)}▏  Enter save · Esc cancel`)):null,
    !model || model.error
      ? h(Box, { flexGrow: 1, height: listRows, marginTop: 1, justifyContent: 'center', alignItems: 'center' }, model?.error ? h(ErrorState) : h(LoadingState))
      : state.route === 'home'
        ? h(HomeDashboard, { model, columns: Math.max(1, columns - 2), rows: homeRows, mode, unicode: capabilities.unicode })
      : h(Box, { flexDirection: mode === 'wide' ? 'row' : 'column', flexGrow: 1, height: listRows, marginTop: 1, overflow: 'hidden' },
      mode === 'wide' || state.focus !== 'inspector'
        ? h(SelectableResourceList, {
          title: state.route === 'harnesses' ? `AI tools · ${model?.harnesses.length ?? 0}` : state.route === 'library' ? `Resources · ${libraryItems.length} / ${(model?.resources.length ?? 0) + localResourceSnapshot.rows.length}` : state.route === 'discover' ? `Results · ${discoveredItems.length}` : state.route === 'tasks' ? `Tasks · ${model.tasks.length}` : state.route === 'files' ? 'Project files' : state.route === 'problems' ? `Problems · ${visibleProblems.length}${visibleProblems.length !== allProblems.length ? ` / ${allProblems.length}` : ''}` : state.route === 'doctor' ? 'Setup and health' : state.route === 'goals' ? 'Goals and reviews' : 'Recent activity',
          items: contentItems,
          selected: currentIndex,
          mode,
          rows: listRows,
          focused: state.focus === 'list',
          unicode: capabilities.unicode,
          ...(state.route === 'library'
            ? { subheading: 'Context list ≤100 · memory search unavailable' }
            : state.route === 'discover'
              ? { subheading: state.discoveryQuery ? `Search: ${state.discoveryQuery}${discoveryLoading ? ' · searching…' : ''}` : 'Type a query to search your approved collections and signed catalogues.' }
              : state.route === 'files' ? { subheading: `Workspace › ${fileDirectory||'.'} · / Search project · Backspace parent · Enter open` }
              : state.route === 'problems' ? { subheading: problemSubheading }
              : {}),
          emptyMessage: state.route === 'harnesses' ? 'No supported AI tools were found.'
            : state.route === 'library' ? 'No resources match these filters.'
              : state.route === 'discover' ? model?.discoveryError ?? 'No matches. Search checks your approved collections and verified pack catalogues.'
              : state.route === 'tasks' ? taskEmptyMessage(model.tasks.length,model.tasksError)
              : state.route === 'files' ? filesError ? `Files unavailable: ${filesError}` : 'No visible project entries here. Symlinks and unsupported special files are hidden.'
              : state.route === 'problems' ? problemLoading ? 'Waiting for the approved language server…' : problemError ?? (currentProblemSnapshot ? `No current problems in ${currentProblemSnapshot.filePath}.` : 'Open a text file in Files, then press r. Only approved language servers run.')
              : state.route === 'goals' ? 'No goals or reviews yet.'
                : state.route === 'replay' ? 'No replay events recorded.' : 'No health checks available.'
        })
        : null,
      mode === 'wide' || state.focus === 'inspector'
          ? h(Box, { width: mode === 'wide' ? inspectorColumns : '100%', flexShrink: 0, marginLeft: mode === 'wide' ? 1 : 0 }, h(ContextualInspector, { title: state.contextHarness === 'all' ? 'Details' : `Details · ${harnessDisplayName(state.contextHarness) ?? state.contextHarness}`, item: current, focused: state.focus === 'inspector', advanced: state.inspectorAdvanced, unicode: capabilities.unicode, columns: inspectorColumns, rows: listRows, offset: state.inspectorOffset }))
          : null),
    state.route !== 'home' || state.notice
      ? h(Box, { height: 1, marginTop: mode === 'minimal' ? 0 : 1 }, h(Notification, { message: state.notice }))
      : null,
    h(Box, { marginTop: state.route === 'home' && !state.notice ? 1 : 0 },
      h(ShortcutFooter, { columns: Math.max(1, columns - 2), mode, unicode: capabilities.unicode, focus: state.focus, route: state.route, ...(state.route==='files'?{filePreview:Boolean(filePreview),filesAvailable:Boolean(fileRootIdentity)}:{}), ...(state.notice ? { notice: state.notice } : {}) })),
    state.overlay ? h(DialogContents, { overlay: state.overlay, query: state.query, results: searchResults, selected: state.paletteSelection, columns, rows, unicode: capabilities.unicode }) : null,
    projectSearchOpen ? h(ProjectSearchDialog,{query:projectSearchQuery,caseSensitive:projectSearchCase,wholeWord:projectSearchWhole,searching:projectSearchBusy,summary:projectSearchSummary,matches:projectSearchMatches,selected:projectSearchSelected,columns,rows,unicode:capabilities.unicode}) : null,
    lspNavigation ? h(LspNavigationDialog,{operation:lspNavigation.operation,filePath:lspNavigation.filePath,line:lspNavigation.line,character:lspNavigation.character,loading:lspNavigation.loading,...(lspNavigation.error?{error:lspNavigation.error}:{}),...(lspNavigation.result?{result:lspNavigation.result}:{}),locations:lspNavigation.locations,selected:lspNavigation.selected,textOffset:lspNavigation.textOffset,columns,rows,unicode:capabilities.unicode}) : null,
    draftReplacePreview ? h(ProjectReplaceDialog,{phase:draftReplacePreview.phase,path:draftReplacePreview.match.path,line:draftReplacePreview.match.line,before:draftReplacePreview.before,...(draftReplacePreview.after===undefined?{}:{after:draftReplacePreview.after}),replacement:draftReplacePreview.phase==='input'?draftReplaceText:draftReplacePreview.replacement,columns,rows,unicode:capabilities.unicode}) : null,
    fileDraft && editorOpen ? h(FileDraftDialog, { phase: fileDraft.phase, name: cleanProjectFileDisplay(fileDraft.name), text: fileDraft.text, cursor: fileDraft.cursor, selectionAnchor: fileDraft.selectionAnchor, ...(fileDraft.sourcePath ? {sourcePath:fileDraft.sourcePath} : {}), kind: fileDraft.kind, dirty: editorDirty(fileDraft,fileDraft.sourceText), conflict: fileDraft.externalConflict, tabs: fileDrafts.map(row=>({id:row.id,label:row.sourcePath?.split('/').at(-1) ?? (row.name || 'Untitled'),dirty:editorDirty(row,row.sourceText)})), activeId:fileDraft.id, columns, rows, unicode: capabilities.unicode }) : null,
    managementOpen ? h(ManagementDialog, {
      title: 'Contextual management',
      hint: '↑↓ choose   Enter review   Esc close',
      options: managementActions.map(action => ({ label: action.label, detail: action.kind === 'preview-wire' ? `${action.harness} · ${action.scope}` : action.kind === 'install-approved-skill' ? `SHA ${action.sha256.slice(0, 12)}` : action.kind === 'install-pack' || action.kind === 'preview-pack' ? 'Review before install' : 'Explicit confirmation required' })),
      selected: managementIndex,
      ...(managementActions.length ? {} : { details: 'No management operation is supported for this selection and current harness context.' }),
      busy: managementBusy, columns, rows, unicode: capabilities.unicode
    }) : null,
    pendingManagement ? h(ManagementDialog, {
      title: pendingManagement.title,
      hint: managementBusy ? 'Working…' : 'y Confirm   n / Esc Cancel',
      details: pendingManagement.details,
      busy: managementBusy, columns, rows, unicode: capabilities.unicode
    }) : null);
}
