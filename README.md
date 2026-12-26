# NoutyNotes

**Un lugar para tus ideas.**

NoutyNotes es un espacio visual para organizar notas, imágenes, documentos y relaciones sobre un tablero. Guarda el trabajo en archivos locales y comparte un mismo núcleo entre web y Android, sin cuentas ni backend.

*English: a local-first visual workspace for notes, images, documents and their connections. Work is saved as portable files, and one TypeScript core is shared by web and Android. In development.*

> **En desarrollo (0.1.0).** La versión web se puede probar. En Android falta validar la app en un dispositivo físico y todavía no hay un APK publicado.

**[Abrir la demo](https://sebhernandezamoros.github.io/NoutyNotes/)** · [Funcionalidades](#qué-se-puede-hacer) · [Estado](#estado) · [Arquitectura](#arquitectura) · [Ejecutar](#ejecutar) · [Validar](#validar)

![Tablero de NoutyNotes con la plantilla Game Design Document](assets/readme/tablero.jpg)

## Aspectos técnicos

- **Local-first.** Un proyecto es una carpeta o un ZIP con YAML, archivos `.md` y assets. El formato está versionado y las versiones anteriores se conservan.
- **Multiplataforma.** Una sola app Expo para web y Android. Cada plataforma aporta su adaptador de archivos; las reglas son las mismas.
- **Persistencia cuidada.** Detecta cambios externos antes de guardar, protege borradores pendientes y permite recuperar proyectos dañados en una copia aparte.
- **Capas separadas.** El dominio no depende de React, Expo, red ni almacenamiento, y hay pruebas de contrato que lo comprueban.
- **Pruebas.** Vitest para lógica, contratos e integración; Playwright para los flujos web en escritorio y móvil.

## Qué se puede hacer

| Área | Disponible |
| --- | --- |
| Tablero | Mover, redimensionar y conectar tarjetas; marcos, minimapa, selección múltiple, deshacer y rehacer |
| Notas | Editor de texto enriquecido con listas, imágenes y edición del HTML en web |
| Archivos | Biblioteca de assets, visor de PDF, lectura de `.md` y `.txt` |
| Organización | Etiquetas, búsqueda en uno o todos los proyectos, Diario, Archivo y Papelera |
| Inicio | Proyectos recientes y tres plantillas incorporadas: GDD, Storyboard y Research |
| Salida | Exportar e importar ZIP, presentar e imprimir |
| Interfaz | Español e inglés; tema claro, oscuro o del sistema |

El tablero se recorre en dos ejes dentro de un rango amplio (±1 000 000 celdas); no es infinito.

## Estado

| Parte | Situación |
| --- | --- |
| Carpetas locales en navegadores compatibles | Implementado y comprobado en Chrome |
| ZIP para navegadores sin acceso a carpetas | Implementado; falta la aceptación manual en Safari o un móvil real |
| Arranque web sin conexión tras la primera visita | Implementado y probado contra el export local |
| Carpetas en Android | Implementado y validado en emulador; falta un dispositivo físico |
| Impresión en Android | Implementada; falta probarla en un APK |
| Importar, exportar o duplicar plantillas propias desde la interfaz | Pendiente |
| Versión 1 y APK público | Pendiente |

Sin una carpeta elegida, los proyectos viven en el navegador: hay que exportarlos como ZIP para conservarlos.

## Tecnologías

| Herramienta | Versión |
| --- | --- |
| Node.js | 24.11 o posterior de la rama 24 |
| Gestor de paquetes | pnpm 11.17.0, con workspaces |
| Expo | SDK 57 |
| React Native / React | 0.86.3 / 19.2.3 |
| TypeScript | 6.0 |
| Editor web | Lexical |
| Calidad | ESLint, Vitest y Playwright |

## Arquitectura

```text
apps/noutynotes/        App Expo, rutas, pantallas y raíz de composición
packages/domain/       Entidades, invariantes, validación y motor de grilla puros
packages/application/  Puerto WorkspaceStorage y casos de uso
packages/storage/      Formato de archivos, carpetas, memoria y ZIP
packages/ui/           Tokens, temas y medida de ventana compartidos
scripts/               Export y vista previa de Pages y service worker sin conexión
tests/                 Smoke web, contratos, integración y fixtures del formato
```

Las dependencias van hacia dentro: `application` solo depende del dominio, y `storage` implementa el puerto que `application` define. Las tarjetas pertenecen al proyecto y los tableros las muestran por referencia, así que una tarjeta puede aparecer en varios.

Más detalle en [domain](packages/domain/README.md), [application](packages/application/README.md), [storage](packages/storage/README.md), [ui](packages/ui/README.md) y [la app](apps/noutynotes/README.md).

## Ejecutar

```sh
pnpm install --frozen-lockfile
pnpm web
```

Abrir la dirección indicada por Expo, normalmente `http://localhost:8081`.

### Android

Se necesita Android Studio, SDK, Java y un emulador o dispositivo configurados:

```sh
pnpm android:prepare
pnpm android
```

En Windows, la compilación nativa falla si la ruta del repositorio tiene espacios o es larga. Los requisitos están en el [historial del README](wiki/historial-readme.md#android).

## Validar

| Comando | Qué comprueba o genera |
| --- | --- |
| `pnpm check` | Lint, TypeScript y pruebas unitarias |
| `pnpm test:smoke` | Flujos web en escritorio y móvil con Playwright |
| `pnpm test:firefox` | Las pruebas web contra el export en Firefox |
| `pnpm build:pages` y `pnpm test:pages` | Export bajo `/NoutyNotes/` y sus pruebas |
| `pnpm build:web` | Export web estático |
| `pnpm build:android:bundle` | JavaScript y assets de Android; no produce un APK |

Playwright necesita Chromium: `pnpm exec playwright install chromium`. Ver también [las pruebas compartidas](tests/README.md).

## GitHub Pages

Cada push ejecuta [Checks](.github/workflows/ci.yml) (lint, tipos y pruebas críticas). Si pasa en `main`, [Deploy GitHub Pages](.github/workflows/pages.yml) construye, prueba y publica la demo.

## Documentación

- [Historial del README](wiki/historial-readme.md): texto completo anterior, con el detalle por ADR, los registros de validación, la guía de Pages y el plan por etapas.
- [Pruebas](tests/README.md)

## Contribuir

Mantener los cambios acotados, respetar los límites entre capas y ejecutar las comprobaciones relevantes antes de proponer un cambio. Para cambios de interfaz, revisar también escritorio, móvil y ambos temas. Actualizar este README cuando cambien los comandos o el comportamiento disponible.

## Licencia

[MIT](LICENSE).
