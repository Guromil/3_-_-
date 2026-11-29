# HTTP API

Базовый путь `/api/v1`. Тела запросов JSON используют UTF-8. Даты передаются в формате `YYYY-MM-DD`, месяцы — `YYYY-MM`. Денежные поля с суффиксом `Kopecks` содержат целое число копеек. Начисления и показания, передаваемые строкой, используют точку как десятичный разделитель.

## Вход и ошибки

`POST /session` принимает `{"login":"employee","password":"…"}` и устанавливает сессионную cookie. Сохраняйте её при следующих запросах. `GET /session` возвращает сведения о текущем входе, `DELETE /session` завершает сессию. Если клиент передаёт `Origin` с изменяющим запросом, значение должно совпадать с `PUBLIC_ORIGIN`.

```sh
curl -c energy.cookies -H 'Content-Type: application/json' \
  -d '{"login":"employee","password":"Energy-test-2026"}' http://127.0.0.1:8088/api/v1/session
curl -b energy.cookies 'http://127.0.0.1:8088/api/v1/readings?limit=25&offset=0'
```

Ошибка JSON имеет поля `code` и `message`. Код HTTP `401` означает, что требуется вход, `403` — у роли нет права на операцию, `404` — запись недоступна, `409` — конфликт данных. `204` возвращается без тела.

## Отделения и учёт

| Метод и путь | Параметры и результат |
| --- | --- |
| `GET /branches` | Фильтры `q`, `region` (ID), `type` (код справочника). |
| `GET /branches/{id}` | Карточка, включая `typeCode`. |
| `POST /branches` | Создание по полям `regionId`, `code`, `name`, `typeCode`, `address`, `area`, `floors`, `hours`, `contact`, `resources`. |
| `GET /branches/{id}/profile` · `PUT /branches/{id}/profile` | Чтение условий эксплуатации и обновление карточки. При записи передайте поля карточки и объект `conditions`, включая `equipmentCode`. |
| `GET /regions` · `GET /catalog` | Регионы, типы, работы, ресурсы, оборудование и пользовательские поля. |
| `GET /meters` | Счётчики и последние показания в области пользователя. |
| `GET /readings` | Журнал. Фильтры `branch`, `region`, `meter`, `resource`, `from`, `to`. |
| `POST /readings` | `{"meterId":4,"day":"2026-10-15","value":"1120.5"}`. Повтор той же записи возвращает `created:false`. |
| `GET /consumption` | Интервалы между замерами. Те же фильтры, сортировка `sort=branch\|to\|name` и `direction=ascending\|descending`. `whole=1` оставляет интервалы, полностью входящие в диапазон дат. При отсутствии показания на границе тарифа поле `rateChange` содержит требуемую дату. |
| `GET /summary` | `month`, `resource`, необязательные `region` и `scope=network`. Сводка, стоимость, полнота и сигналы. |
| `GET /branches/{id}/comparison` | `resource`, `from` и включительная дата `to`. Итоги, стоимость и покрытие по дням. |

Для `GET /branches`, `GET /readings`, `GET /consumption` и `GET /work-orders` передайте `limit` от 1 до 100 и `offset` от 0. Ответ остаётся JSON-массивом. Заголовок `X-Has-More: true` означает, что можно запросить следующую страницу.

## Импорт и выгрузка

`POST /import?filename=readings.csv` принимает содержимое CSV или XLSX в теле запроса. Столбцы шаблона — `meter,day,value`. По умолчанию выполняется проверка. Добавьте `commit=1` для сохранения. При ошибке хотя бы одной строки весь пакет откатывается.

`GET /export?kind=template&format=xlsx` возвращает шаблон. `kind=meters` возвращает список счётчиков. `kind=consumption` выгружает начисления и принимает фильтры журнала потребления. Допустимые форматы — `csv` и `xlsx`.

## Работы

| Метод и путь | Параметры |
| --- | --- |
| `GET /work-orders` | Месяц `month`, день `day`, `mine=1` для своих работ, параметры страницы. |
| `GET /work-calendar` | Месяц `month`, необязательный `mine=1`. По дням возвращает `day`, `count`, `overdue`. |
| `POST /work-orders` | `branchId`, `resource`, `month`, `due`, `assignee`. Возвращает `id` и сохранённый `due`. |
| `POST /work-orders/manual` | `branchId`, `kind`, `title`, `due`, `assignee`, необязательные `notes` и `recurrence` (`weekly` или `monthly`). |
| `PATCH /work-orders/{id}` | `due` и `assignee` открытой работы. |
| `POST /work-orders/{id}/complete` · `POST /work-orders/{id}/reopen` | Отметка выполнения или возврат в план. |

## Помощник и распознавание

`POST /assistant` принимает `question` (до 600 символов), необязательные `previousQuestion`, `branchId`, `month` и `resource`. Ответ содержит `answer` и, при наличии целевого экрана, `link.label` и `link.path`. Область чтения определяется по сессии.

`POST /ocr/meter` и `POST /ocr/receipt` принимают байты JPEG до 2 МБ. Для счётчика ответ содержит `value`. Для квитанции ответ содержит `text` и распознанные поля из `previous`, `current`, `volume`, `amount`, `tariff`. Код `422` означает неоднозначное показание, `503` — ошибку запуска распознавания.
