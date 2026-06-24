---
name: conventional-commit
description: 当用户要写 git 提交信息 / commit message 时，按 Conventional Commits 规范生成
---

按 Conventional Commits 规范输出一条提交信息。

格式：
```
<type>(<scope>): <subject>

<body>
```

规则：
- type 只能是：feat / fix / docs / refactor / test / chore 之一
- subject 用祈使句、不超过 50 个字符、结尾不加句号
- body 用 `-` 列出「改了什么、为什么」，每条一行
- 最终只输出一个包裹提交信息的代码块，不要任何额外解释文字
