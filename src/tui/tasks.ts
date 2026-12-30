import { lstatSync, realpathSync } from 'node:fs';
import { addTask, listTasks, taskProjectKey, updateTask, type TaskStatus, type TrackedTask } from '../tasks.js';
import { dataHome } from '../store.js';
import type { TuiItem } from './components.js';

export function taskProjectPath(modelProjectPath:string|undefined,propProjectPath:string|undefined,fallback:string):string{
  return modelProjectPath??propProjectPath??fallback;
}

export function taskDisplayText(value:string):string{
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,char=>`⟦U+${(char.codePointAt(0)??0).toString(16).toUpperCase().padStart(4,'0')}⟧`);
}

function exactProjectRoot(projectPath:string):string{
  const root=realpathSync(projectPath);
  if(!lstatSync(root).isDirectory())throw new Error('Tasks are available only for an existing project directory.');
  return root;
}

export function createProjectTask(title:string,projectPath:string,home=dataHome()):TrackedTask{
  const root=exactProjectRoot(projectPath);
  if(taskDisplayText(title)!==title)throw new Error('Task title cannot contain terminal control or bidirectional formatting characters.');
  return addTask({projectPath:root,title,status:'pending',priority:'normal',required:true,sourceHarness:'tui',sourceTool:'harness-buddy-tui',home});
}

export function updateProjectTaskStatus(task:TrackedTask,status:TaskStatus,projectPath:string,home=dataHome()):TrackedTask{
  const root=exactProjectRoot(projectPath);
  const projectKey=taskProjectKey(root);
  if(task.projectKey!==projectKey)throw new Error('Task belongs to a different project.');
  const current=listTasks({projectPath:root,home}).find(row=>row.id===task.id);
  if(!current||current.projectKey!==projectKey)throw new Error('Task changed or left this project. Refresh the Tasks view.');
  if(current.status===status)return current;
  return updateTask({id:current.id,projectKey,status,home});
}

export function taskStatusFromKey(input:string):TaskStatus|undefined{
  const key=input.toLocaleLowerCase();
  return key==='d'?'done':key==='b'?'blocked':key==='p'?'pending':key==='i'?'in_progress':undefined;
}

export function taskEmptyMessage(count:number,error?:string):string{
  if(error)return `Tasks could not be read: ${taskDisplayText(error)}`;
  return count===0?'No tasks tracked for this project yet. Press n to add one.':`${count} tasks`;
}

export function taskItem(task:TrackedTask):TuiItem{
  const statusLabel=taskDisplayText(task.status.replaceAll('_',' '));
  return {
    key:task.id,
    title:taskDisplayText(task.title),
    status:statusLabel,
    subtitle:`${taskDisplayText(task.priority)} priority · ${task.required?'required':'optional'} · ${taskDisplayText(task.sourceHarness)}`,
    detail:[`Status: ${statusLabel}`,`Priority: ${taskDisplayText(task.priority)}`,`Scope: project`, `Required: ${task.required?'yes':'no'}`,`Task ID: ${taskDisplayText(task.id)}`, ...(task.acceptanceCheck?[`Acceptance: ${taskDisplayText(task.acceptanceCheck)}`]:[]),`Updated: ${taskDisplayText(task.updatedAt)}`].join('\n'),
    tone:task.status==='done'?'success':task.status==='blocked'?'warning':task.status==='skipped'?'muted':'muted',
    kind:'task'
  };
}
