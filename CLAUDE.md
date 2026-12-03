# ASS v2.0 (AMET Suite Assist) — notas para Claude

Backend de la app generadora de notas de emergencias médicas que el usuario administra como médico (server.js, routes/, middleware/, db.js).

## Reglas
- **No negociable:** no se guarda información de pacientes (nombres, números de identificación, historias clínicas). Las notas generadas se conservan solo 24 horas. Debe existir siempre una función de administrador para borrar todos los datos archivados.
- El usuario trabaja por pasos numerados y no quiere que se ejecute nada hasta que él diga "proceder".

## Delegación automática por modelo (`.claude/agents/`)
En cada pedido del usuario sobre este proyecto, reparte el trabajo así, sin que haga falta que el usuario lo pida cada vez:
- **Pensar y planear** (decidir el enfoque de algo nuevo o complejo, qué archivos toca, qué puede romperse, en qué orden) → agente `planificador` (Opus).
- **Escribir o editar código** (implementar lo ya decidido, corregir un error) → agente `escritor` (Sonnet).
- **Buscar, leer o investigar** (ubicar dónde vive algo, explicar cómo funciona, investigar la causa de un error) → agente `lector` (Haiku).
Para un pedido simple y acotado resuélvelo tú mismo sin pasar por los tres agentes. Cuando sí delegues, encadena los agentes (planificador → lector si hace falta investigar → escritor) y entrega tú el resultado final al usuario, conciso. Recuerda siempre la regla no negociable de datos de pacientes y el trabajo por pasos, sin importar qué agente esté actuando.
