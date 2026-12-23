# StudyBoard

**Quadro digital de estudos — versão 0.2.0**

O StudyBoard é um espaço pessoal para escrever, desenhar e organizar materiais de estudo em um quadro amplo. O objetivo é permitir que um assistente conectado via MCP insira e organize conteúdos no quadro aberto no navegador.

## Recursos do quadro

- Quadro com zoom e movimentação.
- Desenho livre com caneta, cor e espessura ajustáveis.
- Borracha para remover traços.
- Cartões de texto, fórmulas LaTeX, questões com resposta revelável e vídeos do YouTube.
- Arrastar cartões para reorganizar o quadro.
- Edição, exclusão e limpeza do quadro.
- Desfazer e refazer.
- Salvamento automático no armazenamento local do navegador.
- Importação e exportação de backup `.studyboard`.
- Impressão / exportação em PDF pelo navegador.

## Integração MCP preparada

O repositório agora inclui um servidor no SDK oficial de Python do Model Context Protocol, usando transporte Streamable HTTP.

Ferramentas MCP implementadas:

- `board_get_state`: lê cartões, desenhos, zoom e revisão.
- `board_add_text`: adiciona anotações.
- `board_add_formula`: adiciona fórmulas em LaTeX.
- `board_add_question`: cria exercícios com resposta opcional.
- `board_add_youtube_video`: insere um vídeo do YouTube.
- `board_move_element`: reposiciona um cartão.
- `board_delete_element`: remove um cartão.
- `board_clear`: limpa cartões e desenhos, exigindo confirmação explícita.

O site usa `sync.js` para sincronizar as alterações locais com o servidor e consultar atualizações feitas pelas ferramentas MCP. Assim, quando o navegador está aberto no mesmo servidor, uma ação MCP é refletida no quadro por polling.

## Executar localmente

Requer Python 3.11 ou superior. O servidor carrega automaticamente as variáveis de um arquivo local `.env`.

1. Crie um ambiente virtual e instale as dependências:

```bash
python -m venv .venv
# Windows PowerShell:
.venv\\Scripts\\Activate.ps1
# macOS/Linux:
# source .venv/bin/activate
pip install -r requirements.txt
```

2. Copie `.env.example` para `.env` e defina `STUDYBOARD_ACCESS_TOKEN` com um segredo longo e aleatório. Não envie esse segredo ao GitHub.

3. Configure as variáveis de ambiente no terminal. O servidor não libera as ferramentas MCP nem a API de sincronização sem um token.

Windows PowerShell:

```powershell
$env:STUDYBOARD_ACCESS_TOKEN = "seu-token-longo-e-aleatorio"
$env:STUDYBOARD_ALLOWED_HOSTS = "localhost,localhost:*,127.0.0.1,127.0.0.1:*"
uvicorn server:app --host 127.0.0.1 --port 8000
```

macOS/Linux:

```bash
export STUDYBOARD_ACCESS_TOKEN="seu-token-longo-e-aleatorio"
export STUDYBOARD_ALLOWED_HOSTS="localhost,localhost:*,127.0.0.1,127.0.0.1:*"
uvicorn server:app --host 127.0.0.1 --port 8000
```

4. Abra http://127.0.0.1:8000. O site pedirá o token na primeira sincronização. O token fica apenas no `sessionStorage` da aba.

- Verificação de saúde: `GET /health`
- Estado do quadro: `GET /api/board` (Bearer token obrigatório)
- Atualizar o quadro: `PUT /api/board` (Bearer token obrigatório)
- Endpoint MCP: `/mcp` (Bearer token obrigatório)

## Segurança e privacidade

- Defina um token longo e aleatório antes de iniciar o servidor.
- Não faça commit do arquivo `.env`, do token nem do diretório `data/`.
- O servidor protege chamadas MCP e a API do quadro com autenticação Bearer.
- `/health` é público e não retorna conteúdo do quadro.
- Em hospedagem HTTPS, configure `STUDYBOARD_ALLOWED_HOSTS` com o hostname exato do serviço. Não use curingas amplos.
- A página não expõe os arquivos Python, variáveis de ambiente ou o JSON interno do armazenamento.
- O armazenamento do servidor fica em `data/board.json` por padrão. Configure um volume persistente em `STUDYBOARD_DATA_DIR` quando hospedar.
- O navegador mantém uma cópia local em `localStorage`; exporte backups regularmente.

Os vídeos usam o player sem cookies do YouTube quando a incorporação está permitida. As fórmulas usam MathJax 3 por CDN.

## Limitação de conexão no ChatGPT

O código MCP está no repositório, mas isso **não significa que o plugin já está publicado ou conectado**. Para usá-lo em um chat, será necessário hospedar esse servidor em HTTPS, configurar o token no fluxo de conexão e ter uma conta/workspace do ChatGPT que permita adicionar servidores MCP personalizados. O ChatGPT Sites também depende de disponibilidade de plano e permissões. Não há endpoint público configurado neste repositório.

## Arquivos principais

- `index.html` — estrutura da aplicação.
- `styles.css` — visual e layout responsivo.
- `app.js` — ferramentas, estado e API da página.
- `sync.js` — sincronização autenticada entre navegador e servidor.
- `server.py` — API do quadro e ferramentas MCP.
- `requirements.txt` — dependências Python.

## Próximas etapas

1. Executar e testar o servidor localmente.
2. Adicionar testes automatizados de validação e persistência.
3. Hospedar o servidor em uma URL HTTPS e armazenamento persistente.
4. Criar/publicar a conexão do plugin quando a conta tiver suporte para servidor MCP personalizado.
