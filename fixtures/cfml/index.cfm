<!--- Landing page --->
<cfset title = "Home">
<cfscript>
    function render(required string heading) {
        return "<h1>" & heading & "</h1>";
    }
</cfscript>
<!DOCTYPE html>
<html>
<body>
    <cfoutput>
        <div>#render(title)#</div>
    </cfoutput>
    <cfquery name="users" datasource="app">
        SELECT id, name FROM users WHERE active = 1
    </cfquery>
</body>
</html>
