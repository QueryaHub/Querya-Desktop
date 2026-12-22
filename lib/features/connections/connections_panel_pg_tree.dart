part of 'package:querya_desktop/features/connections/connections_panel.dart';

// ─── PostgreSQL schema tree (#1505) ──────────────────────────────────────────
//
// Metadata definitions only; loading, expansion, filter/pin, context menus and
// indentation come from connections_panel_schema_tree.dart.

class _PgDatabaseNode extends StatefulWidget {
  const _PgDatabaseNode({
    super.key,
    required this.connection,
    required this.databaseName,
    this.onPostgresObjectSelected,
    this.onPostgresOpenSqlWorkspace,
  });

  final ConnectionRow connection;
  final String databaseName;
  final void Function(
    ConnectionRow connection,
    String database,
    String schema,
    String name,
    PostgresObjectKind kind,
  )? onPostgresObjectSelected;
  final OnPostgresOpenSqlWorkspace? onPostgresOpenSqlWorkspace;

  @override
  State<_PgDatabaseNode> createState() => _PgDatabaseNodeState();
}

class _PgDatabaseNodeState extends State<_PgDatabaseNode>
    with TreeLazyLoader<_PgDatabaseNode> {
  bool _expanded = false;
  List<String> _schemas = [];

  void _toggle() {
    setState(() => _expanded = !_expanded);
    if (_expanded && _schemas.isEmpty && !treeLoading) {
      _loadSchemas();
    }
  }

  Future<void> _loadSchemas() => runLazyLoad((apply) async {
        PgLease? lease;
        try {
          lease = await PostgresService.instance.acquire(
            widget.connection,
            database: widget.databaseName,
            mode: PgSessionMode.readOnly,
          );
          final schemas = await lease.connection.listSchemas();
          apply(() => _schemas = schemas);
        } finally {
          lease?.release();
        }
      });

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return QueryaTreeIndentGuide(
      depth: 1,
      child: material.Column(
        crossAxisAlignment: material.CrossAxisAlignment.start,
        mainAxisSize: material.MainAxisSize.min,
        children: [
          QueryaConnectionTreeRow(
            label: widget.databaseName,
            leading: TreeExpandChevron(expanded: _expanded),
            icon: QueryaIcons.database,
            iconSize: QueryaIconSizes.treeConnection,
            iconColor: colors.primary.withValues(alpha: 0.7),
            textStyle: material.TextStyle(
              fontSize: 12,
              color: colors.foreground,
            ),
            verticalPadding: 4,
            expanded: _expanded,
            onTap: _toggle,
            connection: widget.connection,
            onContextRefresh: _loadSchemas,
            onOpenSqlWorkspace: widget.onPostgresOpenSqlWorkspace,
          ),
          QueryaAnimatedExpand(
            expanded: _expanded,
            child: material.Column(
              mainAxisSize: material.MainAxisSize.min,
              crossAxisAlignment: material.CrossAxisAlignment.stretch,
              children: [
                for (final spec in [
                  (
                    'Extensions',
                    QueryaIcons.extension,
                    PostgresObjectKind.databaseExtensions
                  ),
                  (
                    'Foreign data',
                    QueryaIcons.foreignData,
                    PostgresObjectKind.databaseForeignData
                  ),
                ])
                  TreeToolRow(
                    connection: widget.connection,
                    label: spec.$1,
                    icon: spec.$2,
                    onTap: widget.onPostgresObjectSelected == null
                        ? null
                        : () => widget.onPostgresObjectSelected!(
                              widget.connection,
                              widget.databaseName,
                              '',
                              '',
                              spec.$3,
                            ),
                    onContextRefresh: _loadSchemas,
                    onOpenSqlWorkspace: widget.onPostgresOpenSqlWorkspace,
                  ),
                if (treeLoading)
                  const ConnectionTreeLoadingRow.nested()
                else if (treeError != null)
                  TreeLoadError(
                    title: 'Could not load schemas',
                    message: treeError!,
                    onRetry: _loadSchemas,
                  ),
                if (_schemas.isNotEmpty)
                  _PgSchemasNode(
                    connection: widget.connection,
                    databaseName: widget.databaseName,
                    schemas: _schemas,
                    onPostgresObjectSelected: widget.onPostgresObjectSelected,
                    onPostgresOpenSqlWorkspace:
                        widget.onPostgresOpenSqlWorkspace,
                    onRefreshSchemas: _loadSchemas,
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _PgSchemasNode extends StatefulWidget {
  const _PgSchemasNode({
    required this.connection,
    required this.databaseName,
    required this.schemas,
    this.onPostgresObjectSelected,
    this.onPostgresOpenSqlWorkspace,
    required this.onRefreshSchemas,
  });

  final ConnectionRow connection;
  final String databaseName;
  final List<String> schemas;
  final void Function(
    ConnectionRow connection,
    String database,
    String schema,
    String name,
    PostgresObjectKind kind,
  )? onPostgresObjectSelected;
  final OnPostgresOpenSqlWorkspace? onPostgresOpenSqlWorkspace;
  final VoidCallback onRefreshSchemas;

  @override
  State<_PgSchemasNode> createState() => _PgSchemasNodeState();
}

class _PgSchemasNodeState extends State<_PgSchemasNode> {
  bool _expanded = true;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return QueryaTreeIndentGuide(
      depth: 1,
      child: material.Column(
        crossAxisAlignment: material.CrossAxisAlignment.start,
        mainAxisSize: material.MainAxisSize.min,
        children: [
          QueryaConnectionTreeRow(
            label: 'Schemas (${widget.schemas.length})',
            leading: TreeExpandChevron(expanded: _expanded),
            icon: QueryaIcons.schemasFolder,
            iconSize: QueryaIconSizes.treeGroup,
            iconColor: colors.mutedForeground,
            textStyle: material.TextStyle(
              fontSize: 11,
              color: colors.mutedForeground,
            ),
            expanded: _expanded,
            onTap: () => setState(() => _expanded = !_expanded),
            connection: widget.connection,
            onContextRefresh: widget.onRefreshSchemas,
            onOpenSqlWorkspace: widget.onPostgresOpenSqlWorkspace,
          ),
          QueryaAnimatedExpand(
            expanded: _expanded,
            estimatedChildCount: widget.schemas.length,
            child: lazyConnectionTreeList(
              context: context,
              itemCount: widget.schemas.length,
              itemBuilder: (context, index) {
                final schema = widget.schemas[index];
                return _PgSchemaNode(
                  key: material.ValueKey(
                    'pg-schema-${widget.connection.id ?? 0}-${widget.databaseName}-$schema',
                  ),
                  connection: widget.connection,
                  databaseName: widget.databaseName,
                  schemaName: schema,
                  onPostgresObjectSelected: widget.onPostgresObjectSelected,
                  onPostgresOpenSqlWorkspace: widget.onPostgresOpenSqlWorkspace,
                );
              },
            ),
          ),
        ],
      ),
    );
  }
}

class _PgSchemaNode extends StatefulWidget {
  const _PgSchemaNode({
    super.key,
    required this.connection,
    required this.databaseName,
    required this.schemaName,
    this.onPostgresObjectSelected,
    this.onPostgresOpenSqlWorkspace,
  });

  final ConnectionRow connection;
  final String databaseName;
  final String schemaName;
  final void Function(
    ConnectionRow connection,
    String database,
    String schema,
    String name,
    PostgresObjectKind kind,
  )? onPostgresObjectSelected;
  final OnPostgresOpenSqlWorkspace? onPostgresOpenSqlWorkspace;

  @override
  State<_PgSchemaNode> createState() => _PgSchemaNodeState();
}

class _PgSchemaNodeState extends State<_PgSchemaNode>
    with TreeLazyLoader<_PgSchemaNode> {
  bool _expanded = false;
  List<String> _tables = [];
  List<String> _views = [];
  List<String> _matviews = [];
  List<String> _functions = [];
  List<String> _sequences = [];
  bool _loaded = false;

  void _toggle() {
    setState(() => _expanded = !_expanded);
    if (_expanded && !_loaded && !treeLoading) {
      _loadObjects();
    }
  }

  Future<void> _loadObjects() => runLazyLoad((apply) async {
        PgLease? lease;
        try {
          lease = await PostgresService.instance.acquire(
            widget.connection,
            database: widget.databaseName,
            mode: PgSessionMode.readOnly,
          );
          final conn = lease.connection;
          final tables = await conn.listTables(schema: widget.schemaName);
          final views = await conn.listViews(schema: widget.schemaName);
          List<String> matviews = [];
          try {
            matviews =
                await conn.listMaterializedViews(schema: widget.schemaName);
          } catch (e, st) {
            logIgnored('PgTree.materializedViews', e, st);
            // pg_matviews / permissions may fail on some servers; keep tree usable.
          }
          final functions = await conn.listFunctions(schema: widget.schemaName);
          final sequences = await conn.listSequences(schema: widget.schemaName);
          apply(() {
            _tables = tables;
            _views = views;
            _matviews = matviews;
            _functions = functions;
            _sequences = sequences;
            _loaded = true;
          });
          final cacheId = widget.connection.id;
          if (cacheId != null) {
            QueryaSchemaObjectCache.instance.merge(
              cacheId,
              QueryaSchemaObjectCache.scopePostgres(widget.databaseName),
              [
                for (final (kind, names) in [
                  (QueryaSchemaObjectKind.table, tables),
                  (QueryaSchemaObjectKind.view, views),
                  (QueryaSchemaObjectKind.materializedView, matviews),
                ])
                  for (final name in names)
                    QueryaSchemaObject.postgres(
                      database: widget.databaseName,
                      schema: widget.schemaName,
                      name: name,
                      kind: kind,
                    ),
              ],
            );
          }
        } catch (e) {
          apply(() {
            _tables = _views = _matviews = _functions = _sequences = [];
            _loaded = false;
          });
          rethrow;
        } finally {
          lease?.release();
        }
      });

  /// Metadata definitions for the schema node's collapsible object groups
  /// (#1505): labels, icons, kinds and items feed the shared group widget.
  List<Widget> _objectGroups() => [
        for (final (label, icon, itemIcon, kind, items) in [
          (
            'Tables',
            QueryaIcons.tableGroup,
            QueryaIcons.tableLeaf,
            PostgresObjectKind.table,
            _tables
          ),
          (
            'Views',
            QueryaIcons.viewGroup,
            QueryaIcons.viewLeaf,
            PostgresObjectKind.view,
            _views
          ),
          (
            'Materialized views',
            QueryaIcons.materializedViewGroup,
            QueryaIcons.materializedViewLeaf,
            PostgresObjectKind.materializedView,
            _matviews
          ),
          (
            'Functions',
            QueryaIcons.functionGroup,
            QueryaIcons.functionLeaf,
            PostgresObjectKind.function,
            _functions
          ),
          (
            'Sequences',
            QueryaIcons.sequenceGroup,
            QueryaIcons.sequenceLeaf,
            PostgresObjectKind.sequence,
            _sequences
          ),
        ])
          _TreeObjectGroupNode(
            connection: widget.connection,
            label: label,
            icon: icon,
            itemIcon: itemIcon,
            items: items,
            leafKeySegments: [
              'pg',
              kind.name,
              widget.databaseName,
              widget.schemaName,
            ],
            databaseName: widget.databaseName,
            schemaName: widget.schemaName,
            openSqlKind: kind,
            onRefresh: _loadObjects,
            onOpenSqlWorkspace: widget.onPostgresOpenSqlWorkspace,
            selects: (sel, item) =>
                sel.selectedPostgresObject?.database == widget.databaseName &&
                sel.selectedPostgresObject?.schema == widget.schemaName &&
                sel.selectedPostgresObject?.name == item &&
                sel.selectedPostgresObject?.kind == kind,
            onItemTap: widget.onPostgresObjectSelected == null
                ? null
                : (name) => widget.onPostgresObjectSelected!(
                      widget.connection,
                      widget.databaseName,
                      widget.schemaName,
                      name,
                      kind,
                    ),
          ),
      ];

  List<Widget> _schemaToolRows() => [
        for (final (label, icon, kind) in [
          ('Indexes', QueryaIcons.indexes, PostgresObjectKind.schemaIndexes),
          ('Triggers', QueryaIcons.triggers, PostgresObjectKind.schemaTriggers),
          ('Types', QueryaIcons.types, PostgresObjectKind.schemaTypes),
        ])
          TreeToolRow(
            connection: widget.connection,
            label: label,
            icon: icon,
            onTap: widget.onPostgresObjectSelected == null
                ? null
                : () => widget.onPostgresObjectSelected!(
                      widget.connection,
                      widget.databaseName,
                      widget.schemaName,
                      '',
                      kind,
                    ),
            onContextRefresh: _loadObjects,
            onOpenSqlWorkspace: widget.onPostgresOpenSqlWorkspace,
          ),
      ];

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return QueryaTreeIndentGuide(
      depth: 1,
      child: material.Column(
        crossAxisAlignment: material.CrossAxisAlignment.start,
        mainAxisSize: material.MainAxisSize.min,
        children: [
          QueryaConnectionTreeRow(
            label: widget.schemaName,
            leading: TreeExpandChevron(expanded: _expanded),
            icon: QueryaIcons.schema,
            iconSize: QueryaIconSizes.treeGroup,
            iconColor: colors.primary.withValues(alpha: 0.6),
            textStyle: material.TextStyle(
              fontSize: 12,
              color: colors.foreground,
            ),
            expanded: _expanded,
            onTap: _toggle,
            connection: widget.connection,
            onContextRefresh: _loadObjects,
            onOpenSqlWorkspace: widget.onPostgresOpenSqlWorkspace,
          ),
          QueryaAnimatedExpand(
            expanded: _expanded,
            child: material.Column(
              mainAxisSize: material.MainAxisSize.min,
              crossAxisAlignment: material.CrossAxisAlignment.stretch,
              children: [
                if (treeLoading)
                  const ConnectionTreeLoadingRow.nested()
                else if (treeError != null)
                  TreeLoadError(
                    title: 'Could not load objects',
                    message: treeError!,
                    onRetry: _loadObjects,
                  ),
                if (_loaded && treeError == null) ...[
                  ..._objectGroups(),
                  ..._schemaToolRows(),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}
