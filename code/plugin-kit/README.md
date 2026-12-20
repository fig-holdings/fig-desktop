# fig-plugin-kit：业务插件工具包

以 Fig 为基座开发业务插件时可以直接取用的通用代码。它不是 DSH 插件，Fig 不加载它；业务插件在源码里引用它，打包时由本目录的 `pack.mjs` 把用到的部分放进插件包，签名后的包不依赖本目录。

| 文件 | 用途 | 运行在 |
| --- | --- | --- |
| `client-panel.js` | 左侧面板的通用页面：页头与标签、概览数字、筛选、对象列表与分页、只读侧栏、行菜单、确认对话框、空状态与失败状态、错误边界 | 页面（内联进插件的 `client.js`） |
| `object-index.js` | 对象摘要索引：每个对象一条小摘要，与对象的修订保持一致，列表页只读摘要 | 插件进程 |
| `kv-tables.js` | 键值存储表：DSH 域存储（每条记录一个文件）或内存（测试） | 插件进程 |
| `pack.mjs` | 打包步骤：页面模块内联、工具包模块拷进包内、记录工具包版本 | 打包脚本 |

版本见 `package.json`（当前 0.1.1）。改动任何模块都要递增版本号，插件包里记录的版本才能对应到代码。

## 怎样引用

插件源码按相对路径引用本目录，源码直跑和单测不需要任何构建步骤：

```js
// 插件进程代码，例如 packages/<plugin>/index.js
import { openDomainTables } from '../../../../code/plugin-kit/kv-tables.js'
import { createObjectIndex } from '../../../../code/plugin-kit/object-index.js'
```

```js
// 页面代码 client.js：打包时整行换成 client-panel.js 的内容
/* @inline kit:client-panel.js */
```

依赖方向只能是插件引用工具包；工具包不引用任何插件，模块之间只用本目录内的相对路径。

## 模块 API

### client-panel.js

```js
const kit = objectPanelKit(React, ReactDOM, ui)
```

- `React`：页面的 React。`ReactDOM`（可选）：对话框画在 `<body>` 末尾时用。`ui`（可选）：DSH 页面组件 `{ Modal, Button, Input, Switch, Menu }`，有则对话框和控件用 DSH 原生样式，没有则画等价的简易版本。
- 不含任何 import，供内联。样式按 DSH 原生页：内容宽 960px，标题 20/500，使用 DSH 主题变量（深浅色跟随），强调色为 Fig 橙。根节点带 `data-fig-object-panel`，样式只作用于面板内部。

返回的组件：

| 组件 | 说明 |
| --- | --- |
| `Page({ title, tabs, tab, onTab, action, pane, children })` | 页面骨架：页头（标题、标签 `[{ id, label }]`、一个主操作），右侧可挂 `pane` |
| `Metrics({ items, active, onPick })` | 概览数字 `[{ id, label, value, accent }]`，最多显示 4 个；点击筛选，再点取消 |
| `FilterBar({ segments, active, onPick, search, onSearch, placeholder })` | 分段筛选加搜索框 |
| `List({ items, rowKey, row, selected, onSelect, pageSize, columns, strings, label })` | 对象列表，带分页。`row(item)` 返回 `{ title, subtitle, lead, dot, middle, aside, menu, tooltip }`；`columns` 为与之对应的 CSS 列模板；`strings` 为 `{ more, previous, next, range(from, to, total) }` |
| `Pane({ title, actions, onClose, closeLabel, children })` | 选中对象的只读侧栏 |
| `KV`、`Section`、`MiniList`、`RowCard`、`Field` | 侧栏与表单里的排版块 |
| `Menu`、`MoreButton` | 行菜单（只放对象级操作） |
| `Dialog({ title, description, actions, onClose, wide, children })` | 确认对话框；`actions[].onClick` 返回 `{ ok: false, error }` 时对话框保持打开并显示错误。`wide`：`true` 为带卡片的表单宽度（560px），`'report'` 为阅读长文的宽度（1100px） |
| `Button`、`TextInput`、`Toggle`、`Select` | 控件；有 `ui` 时用 DSH 的 |
| `Empty`、`Failure` | 空状态、读取失败（可重试） |
| `Boundary` | 错误边界：渲染出错只影响面板本身 |
| `Icons`、`ensureStyle()` | 图标；注入一次样式 |

示例：

```js
function MyPanel() {
  const { Page, Metrics, List, Empty } = kit
  const [items, setItems] = React.useState([])
  return h(Page, { title: '项目', action: h(kit.Button, { variant: 'primary', onClick: create }, '新建') },
    h(Metrics, { items: [{ id: 'all', label: '全部', value: items.length }] }),
    items.length ? h(List, { items, rowKey: x => x.id, row: x => ({ title: x.name, aside: x.state }), columns: '1fr 120px 32px', strings })
      : h(Empty, { title: '还没有项目', text: '新建一个开始。' }))
}
```

### object-index.js

```js
const index = createObjectIndex({ table, summarize, version, load, release, onChange, onError, retryMs })
```

- `table`：存摘要的表（`get`、`put`、`keys`），通常是 `kv-tables` 的一张表。
- `summarize(input, previous)`：由对象的已提交状态算摘要；返回值里的 `rev` 是摘要对应的对象修订号。
- `version`：摘要格式版本；格式变了就加 1，旧摘要会被重建。
- `load(id)`：重建时从对象本身读出 `summarize` 的输入；`release(id)`（可选）释放这次读取占用的资源。
- `onChange(id)`、`onError(error, { id, step })`：摘要写入后、出错时的回调；`retryMs` 为失败后的重试间隔，默认 60 秒。

与对象修订保持一致的约定：写修订 N 之前 `begin(id, N)` 给摘要打上 `pending: N`；写完后 `commit(id, input)` 重算并去掉标记。进程在两步之间退出或写摘要失败，标记会留下，由 `reconcile(ids)`（启动时）和重试定时器逐个重建。写摘要失败从不让对象本身的写入失败。

其他方法：`get(id)`、`stale(id)`（缺失、带标记或格式过旧）、`rebuild(id)`、`close()`。重建不会把摘要退回到更旧的修订。

```js
const index = createObjectIndex({ table: tables.summaries, version: 1,
  summarize: obj => ({ rev: obj.rev, title: obj.title, state: obj.state }),
  load: id => store.read(id) })
store.hooks = { beforeCommit: ({ id, rev }) => index.begin(id, rev), afterCommit: ({ id, object }) => index.commit(id, object) }
void index.reconcile(store.ids())
```

### kv-tables.js

```js
const { tables, close } = await openDomainTables(ctx.storageDomain, { defineDomain, domainTable }, z, 'my-plugin-index', ['summaries', 'items'])
const { tables } = memoryTables(['summaries', 'items'], { fail: (table, key) => false })   // 测试用
```

- 打开 DSH 域存储 `name`（版本 1，`per-record` 布局，每条记录一个文件），每个表名一张表；`z` 为 DSH 自带的 zod。记录是普通 JSON 对象，内容由插件自己校验。
- 每张表：`get(key)`、`put(key, value)`、`delete(key)`、`keys()`、`values()`。读出的是副本，改它不影响存储。
- `memoryTables` 是同样接口的内存版；`fail` 返回 true 时该次写入抛错，用于测试失败路径。

## 打包方式

插件的打包脚本先把插件目录拷到临时目录，再调用：

```js
import { inlineClient, vendorKit } from '../../../code/plugin-kit/pack.mjs'

vendorKit(sourceDir, stagedDir)            // 先拷工具包模块、改写 import
const client = join(stagedDir, 'client.js')
writeFileSync(client, inlineClient(readFileSync(client, 'utf8'), rel => readFileSync(join(sourceDir, rel), 'utf8')))
```

- **`inlineClient(source, read)`**：把只含 `/* @inline <路径> */` 的一行换成该文件内容，并去掉 `export [async] function|const|let|class` 的 `export`；其他写法（`export default`、`export { … }`）报错，因为页面按普通脚本加载。内联进来的文件里的 `@inline` 不再展开（只一层）。
  - `<路径>`：插件包内的文件，相对包根，禁止 `..` 与绝对路径；`read` 也不应跟随链接读到包外；
  - `kit:<文件>`：本工具包的模块，只能是本目录下的文件名；
  - 前后各加一行注释，工具包模块的注释写明名称与版本，格式为 `// ---- inlined from <名称>@<版本>/<文件> ----`；
  - 文件不存在或前缀不认识时报错。
- **`vendorKit(sourceDir, stagedDir, { into = 'kit' })`**：找出临时目录里 `.js`、`.mjs` 文件的相对 import（按源码位置解析），落在工具包里的改写为指向包内 `kit/` 的相对路径，并把这些模块（连同它们引用的工具包模块）原样拷进 `kit/`；再写 `kit/VERSION.json` 记录工具包名称、版本与拷入的文件。插件没有引用工具包时什么也不做（返回 `null`）。插件自己已有 `kit/` 目录、工具包模块引用了工具包以外的文件，或改写后包内仍有指向包外的相对引用（`require()` 也算）时报错，报错前不写任何文件。

这样，签名后的包自足；源码中的 import 改写后与「模块本来就放在包内 `kit/`」时完全相同。

## 测试

`code/tests/plugin-kit.test.mjs`，随 `code/` 的 `npm test` 运行；类型检查随 `npm run typecheck`（`tsconfig.plugins.json`）。
