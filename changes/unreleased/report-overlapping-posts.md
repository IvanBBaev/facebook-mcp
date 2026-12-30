### Fixed

- **`facebook_get_page_report` lists each top post once.** When two pages of published posts overlap, the report keeps the first in-window observation of each post and avoids duplicate insights requests. The scanned count still includes repeated rows.
