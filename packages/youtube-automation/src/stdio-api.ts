import {randomBytes} from "node:crypto";
import type {ChildProcessWithoutNullStreams} from "node:child_process";

/** Request IDs correlate replies; writes are never automatically replayed. */
export class YoutubeStdioApi {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, {resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();

  attach(child:ChildProcessWithoutNullStreams) {
    if (this.child === child) return;
    this.detach(this.child, "YouTube 后台已重新启动，请核对上次操作结果");
    this.child=child;
  }

  detach(child:ChildProcessWithoutNullStreams|undefined, reason:string) {
    if (this.child !== child) return;
    this.child=undefined;
    for (const entry of this.pending.values()) {clearTimeout(entry.timer);entry.reject(new Error(reason));}
    this.pending.clear();
  }

  receive(child:ChildProcessWithoutNullStreams, data:Record<string,unknown>) {
    if (data.kind !== "api-result") return false;
    if (child !== this.child || typeof data.id !== "string") return true;
    const entry=this.pending.get(data.id);
    if (!entry) return true;
    this.pending.delete(data.id);
    clearTimeout(entry.timer);
    if (!Number.isInteger(data.status) || Number(data.status)<200 || Number(data.status)>=600) {
      entry.reject(new Error("YouTube 后台返回了无效的进程管道响应"));
    } else if (Number(data.status)>=300) {
      const value=data.value;
      const detail=value && typeof value==="object" && "error" in value ? String(value.error) : `后台错误 ${data.status}`;
      entry.reject(new Error(detail));
    } else entry.resolve(data.value);
    return true;
  }

  request<T>(route:string,body?:unknown,timeoutMs=40_000):Promise<T> {
    const child=this.child;
    if (!child || !child.stdin.writable) return Promise.reject(new Error("YouTube 后台进程管道未连接，请重新启动服务"));
    return new Promise<T>((resolve,reject)=>{
      const id=randomBytes(16).toString("hex");
      const timer=setTimeout(()=>{
        this.pending.delete(id);
        reject(new Error(body===undefined
          ? `YouTube 本机后台读取超时（${route}），后台可能正在等待数据库或其他操作，请查看实时日志。`
          : `YouTube 本机后台未及时返回操作结果（${route}）。操作结果尚未确认，请先刷新核对，避免重复提交。`));
      },timeoutMs);
      this.pending.set(id,{resolve:value=>resolve(value as T),reject,timer});
      child.stdin.write(JSON.stringify({kind:"api",id,method:body===undefined?"GET":"POST",route,...(body===undefined?{}:{body})})+"\n",error=>{
        if (!error) return;
        const entry=this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);clearTimeout(entry.timer);
        entry.reject(new Error(`YouTube 后台进程管道已断开：${error.message}。请重新启动服务并核对上次操作结果。`));
      });
    });
  }
}
