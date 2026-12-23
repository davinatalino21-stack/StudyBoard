---
title: StudyBoard Backend
emoji: 🧠
colorFrom: blue
colorTo: indigo
sdk: gradio
sdk_version: 6.34.0
python_version: 3.12
app_file: app.py
pinned: false
---

# StudyBoard Backend

Backend Gradio Server do [StudyBoard](https://davinatalino21-stack.github.io/StudyBoard/).

## Configuração

Em **Settings → Variables and secrets**, adicione um Secret chamado \`STUDYBOARD_ACCESS_TOKEN\` com um valor aleatório longo. Não publique esse valor.

As ferramentas MCP recebem esse token pelo parâmetro \`access_token\`. A API de sincronização HTTP usa \`Authorization: Bearer <token>\`.

## Endpoints

- \`GET /health\`
- \`GET /api/board\`
- \`PUT /api/board\`
- \`/gradio_api/info\`
- \`/gradio_api/mcp/\`

Ferramentas: \`board_get_state\`, \`board_add_text\`, \`board_add_formula\`, \`board_add_question\`, \`board_add_youtube_video\`, \`board_move_element\`, \`board_delete_element\` e \`board_clear\`.

## Persistência

O estado do servidor fica em memória e pode ser reiniciado quando o Space dormir ou reiniciar. O navegador continua sendo a cópia durável local; exporte backups do quadro regularmente.


Deploy automático: alterações nesta pasta são publicadas no Hugging Face pelo GitHub Actions.

O endpoint `board_gpu_status` faz uma verificação breve e opcional da GPU ZeroGPU. As operações normais do quadro não solicitam GPU.
