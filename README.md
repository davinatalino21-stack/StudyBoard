# StudyBoard

**Quadro digital de estudos — versão inicial 0.1.0**

O StudyBoard é um espaço pessoal para escrever, desenhar e organizar materiais de estudo em um quadro amplo. O objetivo futuro é permitir que o ChatGPT manipule o quadro por meio de uma integração autorizada.

## O que já funciona

- Quadro com zoom e movimentação.
- Desenho livre com caneta, cor e espessura ajustáveis.
- Borracha para remover traços.
- Cartões de texto, fórmulas LaTeX, questões com resposta revelável e vídeos do YouTube.
- Arrastar cartões para reorganizar o quadro.
- Edição e exclusão de cartões.
- Desfazer e refazer.
- Salvamento automático no armazenamento local do navegador.
- Exportação e importação de backup `.studyboard` (JSON).
- Impressão do quadro visível ou salvamento em PDF pelo navegador.

## Executar localmente

A forma mais simples é abrir `index.html` em um navegador moderno. Para evitar restrições do navegador e trabalhar por um servidor local, execute na pasta do projeto:

```bash
python -m http.server 8000
```

Depois abra http://localhost:8000.

A renderização de fórmulas usa MathJax 3 por CDN; é necessária conexão com a internet para carregar a biblioteca. Sem ela, o texto LaTeX ainda fica visível no cartão.

## Dados e privacidade

Nesta versão, o conteúdo fica no `localStorage` do navegador usado. Não há conta, banco de dados, sincronização em nuvem ou envio dos seus estudos para um servidor. Exporte backups regularmente para não depender de um único navegador/dispositivo.

Os vídeos são incorporados com o player sem cookies do YouTube quando o link é reconhecido e o vídeo permite incorporação.

## Integração futura com ChatGPT

O frontend expõe uma API local de página em `window.StudyBoard`:

- `StudyBoard.addText(text)`
- `StudyBoard.addFormula(latex, label?)`
- `StudyBoard.addQuestion(question, answer?, title?)`
- `StudyBoard.addVideo(youtubeUrl, title?)`
- `StudyBoard.getState()`
- `StudyBoard.setTool(tool)`

Esses métodos são pontos de entrada no navegador, **não são ainda um servidor MCP nem uma conexão com o ChatGPT**. Para a integração real, será necessário adicionar um backend/MCP autenticado e um mecanismo seguro para entregar os comandos ao navegador aberto. Não exponha uma API de escrita pública sem autenticação.

## Arquivos

- `index.html` — estrutura da aplicação.
- `styles.css` — visual e layout responsivo.
- `app.js` — ferramentas, estado, interação, salvamento e API da página.

## Próximas etapas

1. Testar e melhorar o quadro em diferentes tamanhos de tela.
2. Adicionar seleção e edição mais avançadas, redimensionamento de cartões e exportação de imagens.
3. Projetar a ponte autenticada entre servidor MCP e a sessão do navegador.
4. Implementar a integração com o ChatGPT quando houver uma forma compatível de conectar o servidor à conta.
