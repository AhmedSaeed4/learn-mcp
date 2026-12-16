const paths={
  boxes:"M12 2 7 5v6l5 3 5-3V5zM7 5l5 3 5-3m-5 3v6M7 10l-5 3v6l5 3 5-3v-5m5-4 5 3v6l-5 3-5-3M2 13l5 3 5-2 5 2 5-3M7 16v6m10-6v6",
  truck:"M2 17V5h13v12H8m7-9h4l3 4v5h-1m-6 0h2M8 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0m13 0a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  box:"M12 2 2 7v10l10 5 10-5V7zM2 7l10 5 10-5m-10 5v10M7 4.5l10 5",
  refresh:"M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5m-4 5a8 8 0 0 0 14 4l3-3m0 5v-5h-5",
  warning:"M12 3 2 21h20zM12 9v5m0 3v.5"
};
export function Icon({name}:{name:keyof typeof paths}){
 return <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.45"><path d={paths[name]}/></svg>
}
export function Brand({role}:{role?:string}){
 return <div className="brand"><svg width="32" height="32" viewBox="0 0 36 36" aria-hidden="true">
 {[ [10,2],[2,16],[18,16] ].map(([x,y])=><g key={x} transform={'translate('+x+','+y+')'} fill="currentColor"><path d="M0 5 8 0l8 5-8 4z"/><path d="M0 6l7 4v8l-7-4z" opacity=".8"/><path d="M16 6l-7 4v8l7-4z" opacity=".5"/></g>)}</svg>
 <strong>Stockroom</strong>{role&&<span>{role}</span>}</div>
}
export function Product({name}:{name:string}){
 const oil=/oil/i.test(name), jar=/ghee|honey/i.test(name), grain=/rice|flour|wheat|sugar|pea|pulse|lentil/i.test(name);
 return <span aria-hidden="true" className="pack">{oil||jar||grain?<svg viewBox="0 0 40 40" width="38" height="38">
 <ellipse cx="20" cy="36" rx="13" ry="2" fill="#000" opacity=".11"/>
 {oil||jar?<><path d={oil?"M16 6h8v6l5 6v16q-9 3-18 0V18l5-6z":"M10 9h20l2 6v17q-12 5-24 0V15z"} fill={oil?"#e9a925":"#f2cf80"} stroke="#ae7d27"/>
 <rect x={oil?15:9} y={oil?3:5} width={oil?10:22} height="5" rx="2" fill="#916226"/><path d="M14 19v12" stroke="white" opacity=".7" strokeWidth="2"/>
 <circle cx="21" cy="24" r="6" fill="#fff7d9"/><path d="M18 27q-2-7 7-7-1 8-7 7" fill="#58744a"/></>:
 <><path d="M8 5q12 2 24 0l-2 6q5 10 1 20l2 4H7l2-5Q5 20 10 11z" fill="#fffcf2" stroke="#b7aa99"/>
 <path d="M10 9h20M10 31h20" stroke="#cabda6"/>
 {Array.from({length:20},(_,i)=><ellipse key={i} cx={12+i%5*4} cy={17+Math.floor(i/5)*3.4} rx="1.8" ry="1.5" fill={/pea|lentil/i.test(name)?"#bd8351":"#e3d4b5"}/>)}</>}</svg>:<Icon name="box"/>}</span>
}
export function Health({healthy,total}:{healthy:number;total:number}){
 const percent=total?Math.round(100*healthy/total):null;
 return <div className="health"><div className="dial"><svg aria-hidden="true" viewBox="0 0 120 120">
 {Array.from({length:40},(_,i)=><path key={i} transform={"rotate("+i*9+" 60 60)"} d="M60 5v12" strokeWidth="6" stroke={i<Math.round(40*(percent??0)/100)?"var(--sage)":"var(--track)"}/>)}</svg>
 <div><strong>{percent===null?"--":percent+"%"}</strong>{total?"Healthy":"No stock lines"}</div></div>
 <small>{healthy} of {total} stock lines</small></div>
}
