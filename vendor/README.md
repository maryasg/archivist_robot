# Локальные зависимости

Библиотеки сохранены рядом с сайтом: для работы этой версии не нужен запрос к CDN во время открытия страницы. Для первой загрузки самого сайта всё равно требуется сеть. Офлайн-кэш и service worker не настроены.

## Three.js 0.160.0

Источник: https://www.npmjs.com/package/three/v/0.160.0

Сохранены:

- `three/three.module.js`: https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js
- `three/addons/controls/OrbitControls.js`: https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js
- `three/addons/renderers/CSS3DRenderer.js`: https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/renderers/CSS3DRenderer.js
- `three/LICENSE`: MIT License.

## MindAR 1.2.5

Источник: https://www.npmjs.com/package/mind-ar/v/1.2.5

Сохранены без изменения содержимого:

- `mindar/mindar-image-three.prod.js`
- `mindar/controller-mGt1s8dJ.js`
- `mindar/ui-fBadYuor.js`
- `mindar/LICENSE`: MIT License.

URL файлов: `https://cdn.jsdelivr.net/npm/mind-ar@1.2.5/dist/ИМЯ_ФАЙЛА`.

MindAR содержит встроенный controller worker и зависимости TensorFlow.js; исходные уведомления об авторских правах сохранены в собранных файлах. Статические импорты этих файлов замкнуты на локальные файлы и import map. Требуются WebGL, поддержка модулей и доступ к камере в безопасном контексте.

Совместимая связка версий выбрана по официальному примеру:
https://hiukim.github.io/mind-ar-js-doc/more-examples/threejs-image/

Для замены библиотек необходимо обновлять и проверять комплект целиком. Не обновляйте отдельно только имя версии в одном файле.

## qrcode-generator 1.4.4

Генерирует QR локально, без передачи URL внешнему сервису.

- Исходный проект: https://github.com/kazuhikoarase/qrcode-generator
- `qrcode-generator/qrcode.js`: https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js
- `qrcode-generator/README.md`: документация из того же npm-пакета.
- `qrcode-generator/LICENSE`: MIT, текст из корня исходного проекта.

## Адаптер приложения

`js/ar.js` использует подкласс `MindARThree`, не меняя vendor-файлы. Он сохраняет исходные ошибки доступа к камере, останавливает поздно разрешённые потоки после отмены и загружает уже полученный `.mind` через `Controller.addImageTargetsFromBuffer`. Инициализация anchor и преобразование матриц повторяют официальный адаптер этой версии; для Controller используется экспорт `C` из закреплённого `controller-mGt1s8dJ.js`. При обновлении MindAR это место нужно сверить с исходным адаптером:

https://github.com/hiukim/mind-ar-js/blob/1.2.5/src/image-target/three.js

Проверена логика разрешений, отмены, matrix/found/lost и остановки на mock-объектах; реальное распознавание и плавность требуют проверки на телефонах с камерой.
