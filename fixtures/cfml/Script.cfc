component displayname="Users" accessors="true" {
    property name="datasource" type="string";

    function init(required string datasource) {
        variables.datasource = arguments.datasource;
        return this;
    }

    public query function findAll() {
        return queryExecute("SELECT id, name FROM users", {}, { datasource: variables.datasource });
    }

    private void function log(required string message) {
        writeLog(text = arguments.message);
    }
}
