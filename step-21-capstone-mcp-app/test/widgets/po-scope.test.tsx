// @vitest-environment jsdom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {webcrypto} from "node:crypto";
import {BroadcastChannel} from "node:worker_threads";
import {expect,it,vi} from "vitest";
import {PoCardApp} from "../../widgets/po-card/main";

const hosts=vi.hoisted(()=>[] as Array<{
  ontoolresult:(result:unknown)=>void; callServerTool:ReturnType<typeof vi.fn>
}>);
vi.mock("@modelcontextprotocol/ext-apps/react",async()=>{
  const {useState}=await import("react");
  return {
    useHostStyles:()=>{}, useDocumentTheme:()=>"light",
    useApp:({onAppCreated}:{onAppCreated:(app:unknown)=>void})=>{
      const [app]=useState(()=>{
        const host={getHostContext:()=>null, updateModelContext:vi.fn(), callServerTool:vi.fn(), ontoolresult:()=>{}};
        onAppCreated(host);hosts.push(host);return host;
      });
      return {app,isConnected:true};
    },
  };
});

it("keeps different PO and company cards live and supersedes only the matching context",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("crypto",webcrypto);
  vi.stubGlobal("BroadcastChannel",BroadcastChannel);
  const close=vi.spyOn(BroadcastChannel.prototype,"close");
  const post=vi.spyOn(BroadcastChannel.prototype,"postMessage");
  const container=document.createElement("div");
  const root=createRoot(container);
  const order=(poId:string,organizationId="a")=>({structuredContent:{
    organizationId,poId,poNumber:"PO-"+poId,status:"pending_approval",warehouseCode:"NORTH",lines:[],
    priceVisibility:"redacted_for_staff",dueDate:"2027-01-05",createdAt:"2026-12-12"
  }});
  const buttons=()=>Array.from(container.querySelectorAll("button"));
  try{
    await act(async()=>root.render(<><PoCardApp/><PoCardApp/><PoCardApp/></>));
    await act(async()=>{
      hosts[0]!.ontoolresult(order("private-one"));
      hosts[1]!.ontoolresult(order("private-two"));
      hosts[2]!.ontoolresult(order("private-one","b"));
    });
    await vi.waitFor(()=>expect(post).toHaveBeenCalledTimes(3));
    expect(buttons().map(b=>b.disabled)).toEqual([false,false,false]);
    expect(new Set(post.mock.instances.map(c=>c.name)).size).toBe(3);
    expect(JSON.stringify(post.mock.calls)).not.toContain("private");
    expect(post.mock.instances.every(c=>!c.name.includes("private"))).toBe(true);
    hosts[1]!.callServerTool.mockResolvedValueOnce(order("private-one"));
    await act(async()=>buttons()[1]!.click());
    expect(container.textContent).toContain("did not match");
    hosts[1]!.callServerTool.mockResolvedValueOnce(order("private-two"));
    await act(async()=>buttons()[1]!.click());
    expect(container.textContent).not.toContain("did not match");
    await act(async()=>root.render(<><PoCardApp/><PoCardApp/><PoCardApp/><PoCardApp/></>));
    await act(async()=>hosts[3]!.ontoolresult(order("private-one")));
    await act(async()=>{await vi.waitFor(()=>expect(post.mock.calls.length).toBeGreaterThan(3));});
    await vi.waitFor(()=>expect(buttons().map(b=>b.disabled)).toEqual([true,false,false,false]));
  }finally{
    await act(async()=>root.unmount());
    const closed=close.mock.calls.length;
    vi.restoreAllMocks();vi.unstubAllGlobals();
    expect(closed).toBe(4);
  }
});
